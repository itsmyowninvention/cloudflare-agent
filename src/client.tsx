import { Badge, Button, Empty, InputArea, LinkButton, PoweredByCloudflare, Surface, Text } from '@cloudflare/kumo';
import {
	ArrowUpIcon,
	BrainIcon,
	CaretDownIcon,
	CheckCircleIcon,
	CheckIcon,
	DiscordLogoIcon,
	FilePlusIcon,
	GearIcon,
	MagnifyingGlassIcon,
	MoonIcon,
	NotePencilIcon,
	PaperPlaneRightIcon,
	PlusIcon,
	SignOutIcon,
	StopIcon,
	SunIcon,
	WrenchIcon,
	XCircleIcon,
	XIcon,
} from '@phosphor-icons/react';
import { code } from '@streamdown/code';
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, Ref, RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { Streamdown } from 'streamdown';
import { checkSession, SessionCheckError, signInError, signInPath, signOut, type User } from './access';
import { randomId } from './id';
import type { ModelInfo, ToolInfo, TranscriptMessage, TranscriptPart } from './protocol';
import { loadSessions, renameSession, saveSessions, touchSession, type SessionInfo } from './sessions';
import { readStorage, writeStorage } from './storage';
import { applyTheme, setTheme, storedTheme, systemTheme, type ThemeMode } from './theme';
import { usePiSession, type ConnectionStatus } from './use-pi-session';
import './styles.css';

const SESSION_KEY = 'pi-session';
/** How close to the bottom (px) still counts as "at the bottom". */
const BOTTOM_THRESHOLD = 32;

/** A message projected from a pi entry: anything but a gap. */
type EntryMessage = Exclude<TranscriptMessage, { role: 'gap' }>;

const SUGGESTIONS = [
	{
		icon: <FilePlusIcon size={15} />,
		label: 'Write a file',
		value: 'Write a haiku about Durable Objects to /workspace/haiku.txt, then read it back.',
	},
	{
		icon: <MagnifyingGlassIcon size={15} />,
		label: 'Search the workspace',
		value: 'List the files in /workspace and grep them for "haiku".',
	},
	{
		icon: <NotePencilIcon size={15} />,
		label: 'Draft a plan',
		value: 'Draft a short plan for a personal website in /workspace/plan.md, then show it.',
	},
] satisfies Array<{ icon: ReactNode; label: string; value: string }>;

/** The session this tab shows: the last one it had, or a new one. */
function currentSession(): string {
	const existing = readStorage(SESSION_KEY);
	if (existing) return existing;
	const created = randomId();
	writeStorage(SESSION_KEY, created);
	return created;
}

/** Call `onDismiss` on a press outside `ref`, or on Escape, while `active`. */
function useDismiss(ref: RefObject<HTMLElement | null>, onDismiss: () => void, active: boolean) {
	useEffect(() => {
		if (!active) return;
		const onPointerDown = (event: PointerEvent) => {
			if (!ref.current?.contains(event.target as Node)) onDismiss();
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === 'Escape') onDismiss();
		};
		document.addEventListener('pointerdown', onPointerDown);
		document.addEventListener('keydown', onKeyDown);
		return () => {
			document.removeEventListener('pointerdown', onPointerDown);
			document.removeEventListener('keydown', onKeyDown);
		};
		// A caller whose `onDismiss` changes with each render re-registers these
		// listeners each time: pass it a stable one.
	}, [ref, onDismiss, active]);
}

/** Whether two lists name the same things, in the same order. */
function sameList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((item, index) => item === b[index]);
}

/** How long ago `time` was, for the session menu. */
function ago(time: number): string {
	const minutes = Math.round((Date.now() - time) / 60_000);
	if (minutes < 1) return 'now';
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.round(hours / 24)}d ago`;
}

function textOf(message: TranscriptMessage): string {
	return message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

function ModeToggle() {
	// This browser's choice, or null while it only follows its OS.
	const [chosen, setChosen] = useState<ThemeMode | null>(storedTheme);
	// The OS's preference, which can change while the page is open.
	const [system, setSystem] = useState(systemTheme);
	const mode = chosen ?? system;

	useEffect(() => {
		const query = window.matchMedia('(prefers-color-scheme: dark)');
		const onChange = () => setSystem(systemTheme());
		query.addEventListener('change', onChange);
		return () => query.removeEventListener('change', onChange);
	}, []);

	// Shown on mount too, as the page may have opened on the OS's preference
	// rather than on a choice. Only a choice is kept: until one is made, the
	// page keeps following the OS.
	useEffect(() => applyTheme(mode), [mode]);

	/** Choose the other mode, and keep that choice. */
	const toggle = () => {
		const next: ThemeMode = mode === 'light' ? 'dark' : 'light';
		setChosen(next);
		setTheme(next);
	};

	return (
		<Button
			variant="ghost"
			shape="square"
			aria-label="Toggle theme"
			onClick={toggle}
			icon={mode === 'light' ? <MoonIcon size={16} /> : <SunIcon size={16} />}
		/>
	);
}

function JsonBlock({ value }: { value: unknown }) {
	return (
		<pre className="max-h-40 overflow-auto rounded-lg bg-kumo-elevated p-2.5 text-xs leading-5 whitespace-pre-wrap break-words">
			{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
		</pre>
	);
}

function ToolCallCard({ part, running }: { part: Extract<TranscriptPart, { type: 'tool-call' }>; running: boolean }) {
	return (
		<details className="rounded-xl border border-kumo-line bg-kumo-base">
			<summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5">
				{running ? (
					<GearIcon size={14} className="animate-spin text-kumo-inactive" />
				) : (
					<CheckCircleIcon size={14} className="text-kumo-success" />
				)}
				<span className="min-w-0 flex-1 truncate text-xs font-semibold">{part.name}</span>
				<Badge variant="secondary">{running ? 'Running' : 'Called'}</Badge>
			</summary>
			<div className="border-t border-kumo-line px-3 py-3">
				<p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-kumo-inactive">Arguments</p>
				<JsonBlock value={part.arguments} />
			</div>
		</details>
	);
}

function ToolResultCard({ part }: { part: Extract<TranscriptPart, { type: 'tool-result' }> }) {
	const text = part.content
		.filter((content) => content.type === 'text')
		.map((content) => (content.type === 'text' ? content.text : ''))
		.join('\n');
	const images = part.content.filter((content) => content.type === 'image');
	return (
		<details className="rounded-xl border border-kumo-line bg-kumo-base">
			<summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5">
				{part.error ? <XCircleIcon size={14} className="text-kumo-danger" /> : <CheckCircleIcon size={14} className="text-kumo-success" />}
				<span className="min-w-0 flex-1 truncate text-xs">
					<span className="font-semibold">{part.name}</span>
					{text ? <span className="ml-2 text-kumo-subtle">{text}</span> : null}
				</span>
				<Badge variant={part.error ? 'destructive' : 'secondary'}>{part.error ? 'Failed' : 'Done'}</Badge>
			</summary>
			<div className="space-y-3 border-t border-kumo-line px-3 py-3">
				{text ? (
					<div>
						<p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-kumo-inactive">Result</p>
						<JsonBlock value={text} />
					</div>
				) : null}
				{images.map((image, index) =>
					image.type === 'image' ? (
						<img
							key={index}
							src={`data:${image.mimeType};base64,${image.data}`}
							alt={`${part.name} output`}
							className="max-w-full rounded-lg"
						/>
					) : null,
				)}
				{part.details !== undefined ? (
					<div>
						<p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-kumo-inactive">Details</p>
						<JsonBlock value={part.details} />
					</div>
				) : null}
			</div>
		</details>
	);
}

function AssistantPart({ part, running }: { part: TranscriptPart; running: boolean }) {
	switch (part.type) {
		case 'text':
			return (
				<Streamdown className="sd-theme text-sm leading-6" plugins={{ code }} controls={false}>
					{part.text}
				</Streamdown>
			);
		case 'thinking':
			return (
				<details className="rounded-xl border border-kumo-line px-3 py-2">
					<summary className="cursor-pointer list-none text-xs font-semibold text-kumo-subtle">Thinking</summary>
					<p className="mt-2 text-xs leading-5 whitespace-pre-wrap text-kumo-subtle italic">{part.text}</p>
				</details>
			);
		case 'tool-call':
			return <ToolCallCard part={part} running={running} />;
		case 'tool-result':
			return <ToolResultCard part={part} />;
		case 'image':
			return <img src={`data:${part.mimeType};base64,${part.data}`} alt="" className="max-w-full rounded-lg" />;
	}
}

function UserMessage({ message }: { message: EntryMessage }) {
	const text = textOf(message);
	return (
		<div className="flex justify-end">
			<div className="max-w-[85%] rounded-2xl rounded-br-md bg-kumo-contrast px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-kumo-inverse">
				{text}
			</div>
		</div>
	);
}

function AssistantMessage({
	message,
	streaming = false,
	runningCallIds,
}: {
	message: EntryMessage;
	streaming?: boolean;
	/**
	 * The ids of the tool calls running now. A call is matched by its id, not
	 * by its tool's name, as one tool may be called more than once over.
	 */
	runningCallIds: readonly string[];
}) {
	return (
		<div className="flex items-start gap-3">
			<div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-kumo-brand text-white">
				<BrainIcon size={17} weight="bold" />
			</div>
			<div className="min-w-0 flex-1 space-y-3">
				{message.parts.map((part, index) => (
					<AssistantPart
						key={`${message.id}-${index}`}
						part={part}
						running={streaming && part.type === 'tool-call' && runningCallIds.includes(part.id)}
					/>
				))}
				{streaming ? <span className="streaming-cursor" /> : null}
				{message.error ? (
					<div role="alert" className="rounded-xl bg-kumo-danger/10 px-4 py-3 text-sm text-kumo-danger">
						{message.error}
					</div>
				) : null}
			</div>
		</div>
	);
}

function ToolMessage({ message }: { message: EntryMessage }) {
	return (
		<div className="ml-11 space-y-2">
			{message.parts.map((part, index) =>
				part.type === 'tool-result' ? <ToolResultCard key={`${message.id}-${index}`} part={part} /> : null,
			)}
		</div>
	);
}

/** A compaction: the model now reads this summary instead of what came before. */
function SummaryNotice({ message }: { message: EntryMessage }) {
	const summary = textOf(message);
	return (
		<details className="group text-center text-xs text-kumo-inactive">
			<summary className="cursor-pointer list-none hover:text-kumo-subtle">
				Earlier messages summarized
				<span className="group-open:hidden"> · Show summary</span>
			</summary>
			<div className="mt-2 rounded-xl border border-kumo-line bg-kumo-base px-4 py-3 text-left">
				<Streamdown className="sd-theme sd-summary text-xs leading-5 text-kumo-subtle" plugins={{ code }} controls={false}>
					{summary}
				</Streamdown>
			</div>
		</details>
	);
}

/**
 * One row of the transcript. Memoized: a streamed token renders the page
 * again, and a row whose message did not change need not render again.
 */
const Message = memo(
	function Message({
		message,
		streaming = false,
		runningCallIds,
		loading = false,
		onFillGap,
	}: {
		message: TranscriptMessage;
		streaming?: boolean;
		runningCallIds: readonly string[];
		loading?: boolean;
		onFillGap?: (gap: Extract<TranscriptMessage, { role: 'gap' }>) => void;
	}) {
		switch (message.role) {
			case 'user':
				return <UserMessage message={message} />;
			case 'assistant':
				return <AssistantMessage message={message} streaming={streaming} runningCallIds={runningCallIds} />;
			case 'tool':
				return <ToolMessage message={message} />;
			case 'notice':
				return message.parts.length === 0 ? null : <p className="text-center text-xs text-kumo-inactive">{textOf(message)}</p>;
			case 'summary':
				return <SummaryNotice message={message} />;
			case 'gap':
				// Entries this tab missed while it was away.
				return (
					<div className="flex justify-center">
						<Button variant="ghost" size="sm" loading={loading} onClick={() => onFillGap?.(message)}>
							Load missing messages
						</Button>
					</div>
				);
		}
	},
	(previous, next) =>
		previous.message === next.message &&
		previous.streaming === next.streaming &&
		previous.loading === next.loading &&
		previous.onFillGap === next.onFillGap &&
		// The calls running come as a new list with each view: what is in it is compared instead.
		sameList(previous.runningCallIds, next.runningCallIds),
);

function Sidebar({ tools, activeTools, onClose }: { tools: readonly ToolInfo[]; activeTools: readonly string[]; onClose: () => void }) {
	return (
		<aside className="flex min-h-0 flex-col border-l border-kumo-line bg-kumo-base" aria-label="Tools">
			<div className="flex h-[68px] shrink-0 items-center justify-between gap-2 border-b border-kumo-line px-4">
				<Text size="sm" bold>
					Tools
				</Text>
				<Button variant="ghost" shape="square" aria-label="Close tools" onClick={onClose} icon={<XIcon size={16} />} />
			</div>
			<div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
				{tools.map((tool) => (
					<Surface key={tool.name} className="rounded-lg p-3 ring ring-kumo-line">
						<div className="flex items-center gap-2">
							{activeTools.includes(tool.name) ? (
								<GearIcon size={14} className="animate-spin text-kumo-accent" />
							) : (
								<WrenchIcon size={14} className="text-kumo-inactive" />
							)}
							<code className="text-xs font-semibold">{tool.name}</code>
						</div>
						<p className="mt-1 text-xs text-kumo-subtle">{tool.description}</p>
					</Surface>
				))}
			</div>
		</aside>
	);
}

/** The models to switch the session to, one row each, the current one marked. */
function ModelRows({
	models,
	currentModel,
	onPick,
}: {
	models: readonly ModelInfo[];
	currentModel: string;
	onPick: (model: ModelInfo) => void;
}) {
	return (
		<>
			{models.map((item) => {
				const key = `${item.provider}/${item.id}`;
				return (
					<button
						key={key}
						type="button"
						role="menuitem"
						onClick={() => onPick(item)}
						className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left hover:bg-kumo-elevated ${
							key === currentModel ? 'bg-kumo-elevated' : ''
						}`}
					>
						<span className="min-w-0 flex-1 truncate text-xs">{item.name || item.id}</span>
						{key === currentModel ? <CheckIcon size={14} className="shrink-0 text-kumo-accent" /> : null}
					</button>
				);
			})}
		</>
	);
}

/**
 * The model badge, as a menu: the session's model by name, and the ones to
 * switch it to. It stands where the badge does, from `sm` up; narrower screens
 * show no badge and switch from the session menu instead.
 */
function ModelMenu({
	models,
	currentModel,
	onPick,
}: {
	models: readonly ModelInfo[];
	currentModel: string;
	onPick: (model: ModelInfo) => void;
}) {
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	const close = useCallback(() => setOpen(false), []);

	// A press outside, or Escape, closes the menu.
	useDismiss(ref, close, open);

	return (
		<div ref={ref} className="relative">
			<button
				type="button"
				aria-haspopup="menu"
				aria-expanded={open}
				aria-label="Model"
				onClick={() => setOpen((value) => !value)}
				className="flex items-center gap-1 rounded"
			>
				<Badge variant="secondary">{currentModel.split('/').at(-1)}</Badge>
				<CaretDownIcon size={12} className="text-kumo-subtle" />
			</button>
			{open ? (
				<div role="menu" className="absolute top-full right-0 z-10 mt-2 w-56 rounded-xl border border-kumo-line bg-kumo-base p-1 shadow-lg">
					<p className="px-3 pt-1 pb-0.5 text-[10px] font-semibold tracking-wide text-kumo-inactive uppercase">Model</p>
					<ModelRows
						models={models}
						currentModel={currentModel}
						onPick={(item) => {
							setOpen(false);
							onPick(item);
						}}
					/>
				</div>
			) : null}
		</div>
	);
}

/**
 * The menu under the session's title: the sessions this browser opened, newest
 * first, to go back to one (each is its own agent, so the Worker still has the
 * transcript), and who is signed in, with a way out. On narrow screens it also
 * switches the model.
 */
function SessionMenu({
	sessions,
	session,
	user,
	models,
	currentModel,
	onOpen,
	onPick,
	onNew,
	onSignOut,
}: {
	sessions: readonly SessionInfo[];
	session: string;
	/** Who is signed in, as the menu shows at its end. */
	user: User;
	models: readonly ModelInfo[];
	/** The session's model, as `provider/model`, until it says its own. */
	currentModel: string;
	onOpen: (id: string) => void;
	onPick: (model: ModelInfo) => void;
	onNew: () => void;
	onSignOut: () => void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	// A press outside, or Escape, closes the menu, as opening the session it shows does.
	const dismiss = useCallback(() => onOpen(session), [onOpen, session]);

	useDismiss(ref, dismiss, true);

	return (
		<div ref={ref} className="relative">
			<button
				type="button"
				aria-haspopup="menu"
				aria-expanded={true}
				className="flex max-w-xs items-center gap-1 rounded text-xs text-kumo-subtle hover:text-kumo-default lg:max-w-sm"
			>
				<span className="truncate">{sessions.find((item) => item.id === session)?.title || `Session ${session.slice(0, 8)}`}</span>
				<CaretDownIcon size={12} />
			</button>
			<div role="menu" className="absolute top-full left-0 z-10 mt-2 w-72 rounded-xl border border-kumo-line bg-kumo-base p-1 shadow-lg">
				{sessions.length === 0 ? (
					<p className="px-3 py-2 text-xs text-kumo-inactive">No other sessions yet</p>
				) : (
					sessions.map((item) => (
						<button
							key={item.id}
							type="button"
							role="menuitem"
							onClick={() => onOpen(item.id)}
							className={`flex w-full items-baseline gap-2 rounded-lg px-3 py-2 text-left hover:bg-kumo-elevated ${
								item.id === session ? 'bg-kumo-elevated' : ''
							}`}
						>
							<span className="min-w-0 flex-1 truncate text-xs">{item.title || `Session ${item.id.slice(0, 8)}`}</span>
							<span className="shrink-0 text-[10px] text-kumo-inactive">{ago(item.updatedAt)}</span>
						</button>
					))
				)}
				{/* Narrow screens have no model badge, so the session menu switches the model. */}
				<div className="mt-1 border-t border-kumo-line pt-1 sm:hidden">
					<p className="px-3 pt-1 pb-0.5 text-[10px] font-semibold tracking-wide text-kumo-inactive uppercase">Model</p>
					<ModelRows models={models} currentModel={currentModel} onPick={onPick} />
				</div>
				<div className="mt-1 border-t border-kumo-line pt-1">
					<Button variant="ghost" size="sm" className="w-full" icon={<PlusIcon size={14} />} onClick={onNew}>
						New session
					</Button>
					<div className="flex items-center gap-1">
						<span className="flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-xs text-kumo-subtle">
							<img src={user.avatarUrl} alt="" className="size-5 shrink-0 rounded-full" />
							<span className="truncate">{user.name}</span>
						</span>
						<Button variant="ghost" size="sm" icon={<SignOutIcon size={14} />} onClick={onSignOut}>
							Sign out
						</Button>
					</div>
				</div>
			</div>
		</div>
	);
}

/** The connection badge: what the socket is doing, and how it reads. */
function connectionStatus(status: ConnectionStatus): { label: string; variant: 'success' | 'secondary' } {
	if (status === 'open') return { label: 'Live', variant: 'success' };
	if (status === 'connecting') return { label: 'Connecting', variant: 'secondary' };
	return { label: 'Reconnecting', variant: 'secondary' };
}

/** What to say while a run is going: a retry, tools waiting, tools running, or the model thinking. */
function runningStatus(retry: { readonly error: string } | null, runningTools: readonly string[], parkedTools: readonly string[]): string {
	if (retry) return `Retrying: ${retry.error}`;
	if (parkedTools.length > 0 && parkedTools.length === runningTools.length) return `${parkedTools.join(', ')} waiting`;
	if (runningTools.length > 0) return `Running ${runningTools.join(', ')}`;
	return 'Waiting for the model';
}

/** What the page asks of the composer from outside. */
type ComposerHandle = {
	/** Replace the draft, as a suggestion does. */
	setPrompt: (text: string) => void;
};

type ComposerProps = {
	ref?: Ref<ComposerHandle>;
	connected: boolean;
	/** A run is going: Enter queues a follow-up, and Steer and Stop take the place of Send. */
	running: boolean;
	onSubmit: (text: string, whenBusy: 'followUp' | 'steer') => void;
	onAbort: () => void;
};

/**
 * Where the user writes. The draft is kept here, so that typing renders the
 * composer and not the transcript above it.
 */
const Composer = memo(function Composer({ ref, connected, running, onSubmit, onAbort }: ComposerProps) {
	const [prompt, setPrompt] = useState('');
	useImperativeHandle(ref, () => ({ setPrompt }), []);

	/**
	 * Send the draft, or nothing when it is blank or no socket is open: the
	 * draft stays for when one is, as the composer is not where a prompt is
	 * dropped.
	 */
	const submit = (whenBusy: 'followUp' | 'steer' = 'followUp') => {
		const text = prompt.trim();
		if (!text || !connected) return;
		setPrompt('');
		onSubmit(text, whenBusy);
	};

	/** Whether Enter in the composer sends: not with Shift, and not while an IME is composing. */
	const isSend = (event: ReactKeyboardEvent<HTMLElement>): boolean => {
		// The Enter that confirms an IME's candidate is part of typing, not a
		// send. Safari ends the composition before that keydown, so the flag is
		// already false there, and gives the key the code 229 instead.
		const composing = event.nativeEvent.isComposing || event.keyCode === 229;
		return event.key === 'Enter' && !event.shiftKey && !composing;
	};

	return (
		<div className="shrink-0 border-t border-kumo-line bg-kumo-base">
			<form
				onSubmit={(event) => {
					event.preventDefault();
					submit();
				}}
				className="mx-auto max-w-3xl px-5 pt-4"
			>
				<div className="flex items-end gap-3 rounded-xl border border-kumo-line bg-kumo-base p-3 shadow-sm transition-shadow focus-within:border-transparent focus-within:ring-2 focus-within:ring-kumo-ring">
					<InputArea
						value={prompt}
						onValueChange={setPrompt}
						onKeyDown={(event) => {
							if (!isSend(event)) return;
							event.preventDefault();
							submit();
						}}
						placeholder={running ? 'Queue a follow-up, or steer the running turn' : 'Ask Pi to use a tool'}
						aria-label="Message Pi"
						disabled={!connected}
						rows={2}
						className="flex-1 !bg-transparent !shadow-none !ring-0 !outline-none focus:!ring-0"
					/>
					{running ? (
						<div className="mb-0.5 flex gap-1.5">
							<Button
								type="button"
								variant="secondary"
								size="sm"
								aria-label="Steer"
								disabled={!connected || prompt.trim() === ''}
								onClick={() => submit('steer')}
							>
								Steer
							</Button>
							<Button
								type="button"
								variant="secondary"
								shape="square"
								aria-label="Stop"
								onClick={onAbort}
								icon={<StopIcon size={18} weight="fill" />}
							/>
						</div>
					) : (
						<Button
							type="submit"
							variant="primary"
							shape="square"
							aria-label="Send message"
							disabled={!connected || prompt.trim() === ''}
							icon={<PaperPlaneRightIcon size={18} />}
							className="mb-0.5"
						/>
					)}
				</div>
			</form>
			<div className="flex items-center justify-center gap-2 px-5 py-3">
				<span className="hidden text-[10px] text-kumo-inactive sm:inline">Enter to send · Shift+Enter for a new line</span>
				<span className="hidden text-kumo-line sm:inline">·</span>
				<PoweredByCloudflare href="https://developers.cloudflare.com/agents/" />
			</div>
		</div>
	);
});

function Chat({
	user,
	defaultModel,
	onSessionLost,
	onSignOut,
}: {
	user: User;
	/** The model a new session runs on, as `provider/model`, until the session says its own. */
	defaultModel: string;
	/** The session ended while the page was open: the page shows the sign-in again. */
	onSessionLost: () => void;
	onSignOut: () => void;
}) {
	const [session, setSession] = useState(currentSession);
	const [sessions, setSessions] = useState(loadSessions);
	const [menuOpen, setMenuOpen] = useState(false);
	const composer = useRef<ComposerHandle>(null);
	const [toolsOpen, setToolsOpen] = useState(() => window.matchMedia('(min-width: 1100px)').matches);
	const endRef = useRef<HTMLDivElement>(null);
	const scrollRef = useRef<HTMLElement>(null);
	// Distance from the bottom to keep while earlier messages load above.
	const keepFromBottom = useRef<number | null>(null);
	// Whether the reader is at the bottom: new messages scroll into view only
	// then, not while they read earlier ones.
	const following = useRef(true);
	const lastScrollTop = useRef(0);
	// A session ends on its own while the page may stay open, and the socket
	// that closed would only show as one that never reconnects: so the Worker
	// is asked, as the page cannot read the cookie. A Worker that cannot be
	// reached says nothing, and the next close asks again.
	//
	// Not once the page is leaving, though. It leaves when the user signs out,
	// and when the session is found ended: the socket closes with it, and to
	// ask then is to find what is already known, and to say it once more over
	// the sign-in.
	const leaving = useRef(false);
	// Whether a close's question is still out: while a socket reconnects,
	// closes come faster than answers, and one question at a time is enough.
	const asking = useRef(false);
	// Whether a close came while one was out. It is asked about once that one
	// answers: the answer may be of a session that ended meanwhile.
	const askedAgain = useRef(false);
	const onClosed = useCallback(() => {
		if (leaving.current) return;
		if (asking.current) {
			askedAgain.current = true;
			return;
		}
		asking.current = true;
		const ask = async () => {
			try {
				const found = await checkSession();
				if (found === null && !leaving.current) {
					// The page leaves with that, and the socket with the page: the
					// close that follows is not asked about.
					leaving.current = true;
					onSessionLost();
				}
			} catch {
				// Nothing is said of a Worker that cannot be reached.
			} finally {
				asking.current = false;
				if (askedAgain.current) {
					askedAgain.current = false;
					onClosed();
				}
			}
		};
		void ask();
	}, [onSessionLost]);
	/** Leave on the user's word: the socket's closing with the page is not a session that ended. */
	const signOutHere = () => {
		leaving.current = true;
		onSignOut();
	};
	const {
		status,
		messages,
		earlier,
		loading,
		live,
		running,
		tools: running_,
		catalog,
		models,
		queued,
		retry,
		model,
		error,
		commandError,
		loadError,
		submit: submitPrompt,
		abort,
		setModel,
		loadEarlier,
		fillGap,
	} = usePiSession(session, onClosed);
	// Until the session exists and names its model, it runs on the Worker's default.
	const currentModel = model ? `${model.provider}/${model.modelId}` : defaultModel;
	const runningTools = running_.map((tool) => tool.name);
	const parkedTools = running_.filter((tool) => tool.parked).map((tool) => tool.name);
	// The calls running now, by id: the transcript's tool calls are matched by it.
	const runningCallIds = running_.map((tool) => tool.callId);
	const newestId = messages.at(-1)?.id;
	const oldestId = messages[0]?.id;

	// The list of sessions is what local storage has.
	useEffect(() => saveSessions(sessions), [sessions]);

	// This session is the one used most recently.
	useEffect(() => {
		setSessions((known) => touchSession(known, session));
	}, [session]);

	// The session's first prompt is its name in the menu.
	const firstPrompt = messages.find((message) => message.role === 'user');
	useEffect(() => {
		if (firstPrompt !== undefined) setSessions((known) => renameSession(known, session, textOf(firstPrompt)));
	}, [session, firstPrompt]);

	// Follow new messages, not the earlier ones loading above.
	useEffect(() => {
		if (following.current) {
			endRef.current?.scrollIntoView({ behavior: 'smooth' });
		}
	}, [newestId, live, running]);

	// Scrolling up stops following; scrolling back to the bottom resumes it.
	const onScroll = () => {
		const scroller = scrollRef.current;
		if (scroller === null) return;
		const fromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
		if (fromBottom <= BOTTOM_THRESHOLD) following.current = true;
		else if (scroller.scrollTop < lastScrollTop.current - 1) {
			following.current = false;
		}
		lastScrollTop.current = scroller.scrollTop;
	};

	// Earlier messages loaded above: keep what was on screen in place.
	useLayoutEffect(() => {
		const scroller = scrollRef.current;
		if (scroller !== null && keepFromBottom.current !== null) {
			scroller.scrollTop = scroller.scrollHeight - keepFromBottom.current;
		}
		if (!loading) keepFromBottom.current = null;
	}, [oldestId, loading]);

	const showEarlier = () => {
		const scroller = scrollRef.current;
		if (scroller !== null) {
			keepFromBottom.current = scroller.scrollHeight - scroller.scrollTop;
		}
		loadEarlier();
	};

	const connected = status === 'open';
	const connection = connectionStatus(status);

	/** Send `text`: idle, it starts a run; during one, it queues a follow-up or steers. */
	const send = useCallback(
		(text: string, whenBusy: 'followUp' | 'steer') => {
			// Sending a message always brings the conversation back to the bottom.
			following.current = true;
			submitPrompt(text, whenBusy);
		},
		[submitPrompt],
	);

	/** Show another session, or the same one: which only closes the menu. */
	const openSession = useCallback(
		(id: string) => {
			setMenuOpen(false);
			if (id === session) return;
			writeStorage(SESSION_KEY, id);
			following.current = true;
			setSession(id);
		},
		[session],
	);

	const newSession = useCallback(() => openSession(randomId()), [openSession]);

	/** Switch this session's model, and close the menu it was picked from. */
	const pickModel = (item: ModelInfo) => {
		setMenuOpen(false);
		setModel(item);
	};

	const empty = messages.length === 0 && !earlier && !live && !running;

	return (
		<div
			className={`grid h-dvh overflow-hidden bg-kumo-elevated text-kumo-default ${
				toolsOpen ? 'lg:grid-cols-[minmax(520px,1fr)_minmax(300px,26vw)]' : 'grid-cols-1'
			}`}
		>
			<section className="flex min-h-0 min-w-0 flex-col" aria-label="Chat">
				<header className="shrink-0 border-b border-kumo-line bg-kumo-base">
					<div className="mx-auto flex h-[68px] max-w-3xl items-center justify-between gap-3 px-5">
						<div className="flex min-w-0 items-center gap-3">
							<div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-kumo-brand text-white">
								<BrainIcon size={20} weight="bold" />
							</div>
							<div className="min-w-0">
								<h1 className="truncate text-base font-semibold">Pi agent</h1>
								{menuOpen ? (
									<SessionMenu
										sessions={sessions}
										session={session}
										user={user}
										models={models}
										currentModel={currentModel}
										onOpen={openSession}
										onPick={pickModel}
										onNew={newSession}
										onSignOut={signOutHere}
									/>
								) : (
									<button
										type="button"
										aria-haspopup="menu"
										aria-expanded={false}
										onClick={() => setMenuOpen(true)}
										className="flex max-w-xs items-center gap-1 rounded text-xs text-kumo-subtle hover:text-kumo-default lg:max-w-sm"
									>
										<span className="truncate">
											{sessions.find((item) => item.id === session)?.title || `Session ${session.slice(0, 8)}`}
										</span>
										<CaretDownIcon size={12} />
									</button>
								)}
							</div>
						</div>
						<div className="flex shrink-0 items-center gap-1.5">
							<div className="hidden sm:block">
								<ModelMenu models={models} currentModel={currentModel} onPick={pickModel} />
							</div>
							<Badge variant={connection.variant}>{connection.label}</Badge>
							<Button
								variant="ghost"
								shape="square"
								aria-label="Tools"
								aria-expanded={toolsOpen}
								onClick={() => setToolsOpen((open) => !open)}
								icon={<WrenchIcon size={16} />}
							/>
							<Button variant="ghost" shape="square" aria-label="New session" onClick={newSession} icon={<PlusIcon size={16} />} />
							<ModeToggle />
						</div>
					</div>
				</header>

				<main ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto">
					<div className="mx-auto max-w-3xl space-y-5 px-5 py-6">
						{empty ? (
							<div className="py-10 sm:py-16">
								<Empty
									icon={<BrainIcon size={32} />}
									title="Ask Pi something that needs a tool"
									description="Tool calls and results stream in as they happen."
								/>
								<div className="mt-6 flex flex-wrap justify-center gap-2">
									{SUGGESTIONS.map((suggestion) => (
										<Button
											key={suggestion.label}
											variant="secondary"
											size="sm"
											icon={suggestion.icon}
											disabled={!connected}
											onClick={() => composer.current?.setPrompt(suggestion.value)}
										>
											{suggestion.label}
										</Button>
									))}
								</div>
							</div>
						) : null}

						{earlier ? (
							<div className="flex justify-center">
								<Button variant="ghost" size="sm" icon={<ArrowUpIcon size={14} />} loading={loading} onClick={showEarlier}>
									Load earlier messages
								</Button>
							</div>
						) : null}

						{messages.map((message) => (
							<Message key={message.id} message={message} runningCallIds={runningCallIds} loading={loading} onFillGap={fillGap} />
						))}

						{live ? <Message message={live} streaming runningCallIds={runningCallIds} /> : null}

						{running && !live ? (
							<div className="flex items-start gap-3">
								<div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-kumo-brand text-white">
									<BrainIcon size={17} weight="bold" />
								</div>
								<Surface className="rounded-xl px-4 py-3 ring ring-kumo-line">
									<div className="flex items-center gap-2 text-sm text-kumo-subtle">
										<GearIcon size={15} className="animate-spin" />
										{runningStatus(retry, runningTools, parkedTools)}
									</div>
								</Surface>
							</div>
						) : null}

						{running_.map((tool) =>
							tool.output ? (
								<pre key={tool.callId} className="ml-11 max-h-40 overflow-auto rounded-lg bg-kumo-elevated p-2.5 text-xs">
									{tool.output}
								</pre>
							) : null,
						)}

						{queued > 0 ? <p className="ml-11 text-xs text-kumo-subtle">{queued} queued behind this run</p> : null}

						{error ? (
							<div role="alert" className="rounded-xl bg-kumo-danger/10 px-4 py-3 text-sm text-kumo-danger">
								{error}
							</div>
						) : null}

						{commandError ? (
							<div role="alert" className="rounded-xl bg-kumo-danger/10 px-4 py-3 text-sm text-kumo-danger">
								{commandError}
							</div>
						) : null}

						{loadError ? (
							<div role="alert" className="rounded-xl bg-kumo-danger/10 px-4 py-3 text-sm text-kumo-danger">
								Could not load the messages: {loadError}
							</div>
						) : null}

						<div ref={endRef} />
					</div>
				</main>

				<Composer ref={composer} connected={connected} running={running} onSubmit={send} onAbort={abort} />
			</section>

			{toolsOpen ? <Sidebar tools={catalog} activeTools={runningTools} onClose={() => setToolsOpen(false)} /> : null}
		</div>
	);
}

/** Sends the browser to Discord to sign in, which the page cannot do in its place. */
function SignIn({ error, retry }: { error?: string; retry?: () => void }) {
	return (
		<div className="grid min-h-dvh place-items-center bg-kumo-elevated px-5 text-kumo-default">
			<Surface className="w-full max-w-sm rounded-2xl p-6 ring ring-kumo-line">
				<div className="flex size-10 items-center justify-center rounded-xl bg-kumo-brand text-white">
					<BrainIcon size={20} weight="bold" />
				</div>
				<h1 className="mt-4 text-base font-semibold">Pi agent</h1>
				<p className="mt-1 text-sm text-kumo-subtle">This agent is private: only members of its Discord server may sign in.</p>
				{error ? (
					<p role="alert" className="mt-3 text-sm text-kumo-danger">
						{error}
					</p>
				) : null}
				<LinkButton href={signInPath} variant="primary" icon={<DiscordLogoIcon size={18} weight="fill" />} className="mt-4 w-full">
					Sign in with Discord
				</LinkButton>
				{retry ? (
					<Button variant="secondary" className="mt-2 w-full" onClick={retry}>
						Check again
					</Button>
				) : null}
			</Surface>
		</div>
	);
}

/**
 * Whether the page may talk to the agent: a session the Worker signed, once
 * it said who is signed in, and the model it named.
 */
type Access =
	| { readonly state: 'checking' }
	| { readonly state: 'signed-out'; readonly error?: string; readonly retry?: () => void }
	| { readonly state: 'ok'; readonly model: string; readonly user: User };

function App() {
	const [access, setAccess] = useState<Access>({ state: 'checking' });
	// Whether the page is still mounted: a check that settles after it is gone
	// says nothing, from wherever it was started.
	const mounted = useRef(false);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	// The session is checked before any socket opens: without one, the socket
	// would only show as one that never connects. And again when the user asks,
	// after the Worker could not say.
	const check = useCallback(() => {
		setAccess({ state: 'checking' });
		// What the last sign-in said is taken out of the address bar now,
		// whatever this check comes to: left there, it would be said again by
		// the next check, or by a reload, long after the sign-in it was about.
		const said = signInError() ?? undefined;
		const run = async () => {
			try {
				const found = await checkSession();
				if (!mounted.current) return;
				if (found === null) {
					// Said once, with the sign-in it was about.
					setAccess({ state: 'signed-out', error: said });
				} else {
					setAccess({ state: 'ok', model: found.model, user: found.user });
				}
			} catch (error) {
				if (!mounted.current) return;
				// The session check's own reasons are for the page; anything else is not.
				const reason = error instanceof SessionCheckError ? error.message : 'Could not reach the server. Try again.';
				// The Worker could not say, so the page asks again when the user does.
				setAccess({ state: 'signed-out', error: reason, retry: check });
			}
		};
		void run();
	}, []);

	useEffect(() => check(), [check]);

	// Stable from render to render, as the chat's socket closes are answered
	// through them.
	const onSessionLost = useCallback(() => setAccess({ state: 'signed-out', error: 'Your session ended. Sign in again.' }), []);
	const onSignOut = useCallback(() => {
		// The page is left whether or not the Worker hears: a session the
		// browser kept is found by the next check, and its cookie ends with
		// its time. That it was not heard is said, all the same.
		const unheard = () =>
			setAccess({
				state: 'signed-out',
				error: 'The server could not be told you signed out. This session ends on its own when its time is up.',
				retry: check,
			});
		void signOut().catch(unheard);
		setAccess({ state: 'signed-out' });
	}, []);

	if (access.state === 'checking') {
		return <div className="grid min-h-dvh place-items-center bg-kumo-elevated text-sm text-kumo-subtle">Checking the session…</div>;
	}
	if (access.state === 'signed-out') {
		return <SignIn error={access.error} retry={access.retry} />;
	}

	return <Chat user={access.user} defaultModel={access.model} onSessionLost={onSessionLost} onSignOut={onSignOut} />;
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');
createRoot(root).render(<App />);

import type { UserInput } from '@earendil-works/pi-durable';
import type { PiWhenBusy } from 'agents/harness/pi';
import { randomId } from './id';
import type { PiClientMessage, PiServerMessage } from './protocol';

/**
 * A command the outbox keeps until it is answered: one that carries an
 * `id`, for its answer to name, and that may be sent again. A `submit` is
 * deduplicated by its operation id, and an `abort` or a `model` change
 * nothing the second time. A `reset` is neither: sent again after its
 * answer was lost, it would wipe the context made since. An `entries` page
 * is the mirror's to keep track of.
 */
export type PiOutboxCommand = Extract<PiClientMessage, { type: 'submit' | 'abort' | 'model' }> & {
	readonly id: string;
};

/** Whether `message` is a command the outbox keeps: one that may be sent again. */
export function isRepeatable(message: PiClientMessage): message is PiOutboxCommand {
	return message.type === 'submit' || message.type === 'abort' || message.type === 'model';
}

/** A submit as the outbox sends it: always named, by id and operation id. */
export type PiOutboxSubmit = Extract<PiClientMessage, { type: 'submit' }> & {
	readonly id: string;
	readonly operationId: string;
};

/** The most commands kept at once, and how long each is kept: past either, the oldest go. */
const LIMIT = 50;
const MAX_AGE_MS = 60 * 60 * 1000;

/**
 * The client's commands no socket has answered, in memory.
 *
 * A connection can drop after the server admitted a prompt but before the
 * client read its result. Each submit carries an `operationId` equal to its
 * message id, which the harness deduplicates on, so sending it again returns
 * the same operation (`accepted: false`) instead of running the prompt
 * twice. The client keeps a submit here until a `result` or `error` with its
 * id arrives, and sends every pending one again when the socket opens.
 *
 * A `submit`, an `abort`, or a `model` sent while no socket is open is
 * kept here for the same next open. Only so many are kept, and only for so
 * long: one that is never answered, as after a failure that lost its
 * answer, is dropped eventually rather than sent again on every reconnect.
 */
export class PiCommandOutbox {
	/** Unanswered commands by id, oldest first. */
	readonly #pending = new Map<string, { readonly command: PiOutboxCommand; readonly at: number }>();

	/** A new submit, kept until it is answered. */
	submit(input: UserInput, whenBusy?: PiWhenBusy): PiOutboxSubmit {
		const id = randomId();
		const command: PiOutboxSubmit = {
			type: 'submit',
			id,
			operationId: id,
			input,
			...(whenBusy === undefined ? {} : { whenBusy }),
		};
		this.keep(command);
		return command;
	}

	/**
	 * Keep `command` until it is answered. One that could not be sent, as no
	 * socket was open, goes out with the pending ones when a socket opens;
	 * one that was sent goes out again then, if its answer was lost.
	 */
	keep(command: PiOutboxCommand): void {
		this.#pending.set(command.id, { command, at: Date.now() });
		this.#prune();
	}

	/** Unanswered commands, oldest first. */
	pending(): PiOutboxCommand[] {
		this.#prune();
		return [...this.#pending.values()].map((entry) => entry.command);
	}

	/** Send every unanswered command again, as the socket opens: those sent, oldest first. */
	sendPending(send: (data: string) => void): PiOutboxCommand[] {
		const commands = this.pending();
		for (const command of commands) send(JSON.stringify(command));
		return commands;
	}

	/** Forget every unanswered command. */
	clear(): void {
		this.#pending.clear();
	}

	/** Drop the command a `result` or `error` answers. */
	receive(message: PiServerMessage): void {
		if (message.type !== 'result' && message.type !== 'error') return;
		if (message.id !== undefined) this.#pending.delete(message.id);
	}

	/** Drop the commands past `LIMIT` or `MAX_AGE_MS`, oldest first. */
	#prune(): void {
		const now = Date.now();
		for (const [id, entry] of this.#pending) {
			if (this.#pending.size <= LIMIT && now - entry.at < MAX_AGE_MS) break;
			this.#pending.delete(id);
		}
	}
}

import type { UserInput } from '@earendil-works/pi-durable';
import type { PiWhenBusy } from 'agents/harness/pi';
import { randomId } from './id';
import type { PiClientMessage, PiServerMessage } from './protocol';

/**
 * A command the outbox keeps for a socket: one that carries an `id`, for its
 * answer to name. A `reset` is not kept, as it must not run twice, nor an
 * `entries` page, which is the mirror's to keep track of.
 */
export type PiOutboxCommand = Extract<PiClientMessage, { type: 'submit' | 'abort' | 'model' }> & {
	readonly id: string;
};

/** A stop or a model switch: sent once, and kept only until it has been. */
export type PiOutboxOnce = Extract<PiClientMessage, { type: 'abort' | 'model' }> & {
	readonly id: string;
};

/** Whether `message` is a stop or a model switch. */
export function isSentOnce(message: PiClientMessage): message is PiOutboxOnce {
	return message.type === 'abort' || message.type === 'model';
}

/** A submit as the outbox sends it: always named, by id and operation id. */
export type PiOutboxSubmit = Extract<PiClientMessage, { type: 'submit' }> & {
	readonly id: string;
	readonly operationId: string;
};

/** The most commands kept at once, and how long each is kept: past either, the oldest go. */
const LIMIT = 50;
const MAX_AGE_MS = 60 * 60 * 1000;

type Kept = {
	readonly command: PiOutboxCommand;
	readonly at: number;
	/** Whether it is kept until answered, or only until it has been sent. */
	readonly until: 'answered' | 'sent';
};

/**
 * The client's commands waiting on a socket, in memory.
 *
 * A connection can drop after the server admitted a prompt but before the
 * client read its result. A submit carries an `operationId` equal to its
 * message id, which the harness deduplicates on, so sending it again returns
 * the same operation (`accepted: false`) instead of running the prompt
 * twice. A submit is kept here until a `result` or `error` with its id
 * arrives, and goes out on every socket that opens until then.
 *
 * A stop or a model switch that could not be sent, as no socket was open,
 * is kept only until it has been sent once. Sent again after its answer was
 * lost, it would act on whatever the session came to since: a stop would
 * stop the next run. Whether it took is what the view shows.
 *
 * Only so many commands are kept, and only for so long: one that is never
 * answered is dropped eventually rather than sent again on every reconnect.
 */
export class PiCommandOutbox {
	/** What is kept, by id, oldest first. */
	readonly #pending = new Map<string, Kept>();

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
		this.#keep(command, 'answered');
		return command;
	}

	/**
	 * Keep a stop or a model switch that could not be sent, as no socket was
	 * open, until a socket has taken it: it goes out with the rest when one
	 * opens, and is kept no longer.
	 */
	keep(command: PiOutboxOnce): void {
		this.#keep(command, 'sent');
	}

	/** What is kept, oldest first. */
	pending(): PiOutboxCommand[] {
		return this.#kept().map((entry) => entry.command);
	}

	/**
	 * Send everything kept, as the socket opens: what went out, oldest first.
	 * A stop or a model switch is kept no longer once it has gone out. What
	 * did not go out stays for the next socket.
	 */
	sendPending(send: (data: string) => void): PiOutboxCommand[] {
		const sent: PiOutboxCommand[] = [];
		for (const entry of this.#kept()) {
			try {
				send(JSON.stringify(entry.command));
			} catch {
				// Not sent: it stays.
				continue;
			}
			sent.push(entry.command);
			if (entry.until === 'sent') this.#pending.delete(entry.command.id);
		}
		return sent;
	}

	/** Forget everything kept. */
	clear(): void {
		this.#pending.clear();
	}

	/** Drop the command a `result` or `error` answers. */
	receive(message: PiServerMessage): void {
		if (message.type !== 'result' && message.type !== 'error') return;
		if (message.id !== undefined) this.#pending.delete(message.id);
	}

	#keep(command: PiOutboxCommand, until: Kept['until']): void {
		// Set anew, so that what is kept again waits in the order of when it
		// was kept last.
		this.#pending.delete(command.id);
		this.#pending.set(command.id, { command, at: Date.now(), until });
		this.#kept();
	}

	/** What is kept, oldest first, once what is past `LIMIT` or `MAX_AGE_MS` is dropped. */
	#kept(): Kept[] {
		const now = Date.now();
		for (const [id, entry] of this.#pending) {
			if (this.#pending.size <= LIMIT && now - entry.at < MAX_AGE_MS) break;
			this.#pending.delete(id);
		}
		return [...this.#pending.values()];
	}
}

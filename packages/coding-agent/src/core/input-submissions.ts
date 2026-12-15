// Correlate a submitted input through hooks, queue selection and retries without changing the transcript.
import { randomUUID } from "node:crypto";
import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, type UserMessage } from "@earendil-works/pi-ai";

/** Session guarantees shared by the extension API and RPC get_state. */
export const SESSION_CAPABILITIES = Object.freeze([
	"inputReceipts",
	"cancelInput",
	"exactInput",
	"responseEnd",
	"sessionTransition",
]);

export interface SubmitInputOptions {
	whenBusy: "reject" | "steer" | "followUp";
	/** Reject changed text or added attachments before the agent can see them. */
	requireExactInput?: boolean;
}

export type InputRejection = "busy" | "no_model" | "auth" | "transformed" | "retired" | "failed";
export type InputResult =
	| { status: "started"; text: string }
	| { status: "handled" | "cancelled" }
	| { status: "rejected"; reason: InputRejection };
export type CancelInputResult = "cancelled" | "too_late" | "not_found";

export interface InputSubmission {
	readonly inputId: string;
	/** Resolves at native user message_start or definitive non-delivery. Never wait in a Pi hook. */
	readonly result: Promise<InputResult>;
	cancel(): CancelInputResult;
}

export interface ResponseEndEvent {
	type: "response_end";
	responseId: string;
	inputIds: readonly string[];
	hasUntrackedInput: boolean;
	status: "completed" | "error" | "aborted";
	errorMessage?: string;
}

export interface PendingInput {
	readonly id: string;
	readonly controller: AbortController;
	readonly resolve: (result: InputResult) => void;
	readonly exact: boolean;
	message?: UserMessage;
}

export class InputSubmissions {
	private readonly pending = new Map<string, PendingInput>();
	private readonly messages = new WeakMap<AgentMessage, { queued: boolean; input?: PendingInput }>();
	private readonly agent: Agent;
	private response?: { responseId: string; inputIds: string[]; hasUntrackedInput: boolean };

	constructor(agent: Agent) {
		this.agent = agent;
	}

	get hasPending(): boolean {
		return this.pending.size > 0;
	}

	begin(id: string, exact: boolean): { input: PendingInput; result: Promise<InputResult> } {
		if (!id || this.pending.has(id) || this.response?.inputIds.includes(id)) {
			throw new Error("Expected a unique, nonempty input id");
		}
		const { promise, resolve } = Promise.withResolvers<InputResult>();
		const input = { id, controller: new AbortController(), resolve, exact };
		this.pending.set(id, input);
		return { input, result: promise };
	}

	finish(input: PendingInput, result: InputResult): void {
		if (this.pending.get(input.id) !== input) return;
		this.pending.delete(input.id);
		if (input.message) this.messages.delete(input.message);
		input.resolve(result);
		if (result.status === "cancelled") input.controller.abort();
	}

	track(message: UserMessage, queued: boolean, input?: PendingInput): void {
		if (input) input.message = message;
		this.messages.set(message, { queued, input });
	}

	queued(lane: "steer" | "followUp"): UserMessage[] {
		return this.agent
			.getQueuedMessages(lane)
			.filter(
				(message): message is UserMessage => message.role === "user" && this.messages.get(message)?.queued === true,
			);
	}

	queueIds(messages: readonly UserMessage[]): (string | null)[] | undefined {
		if (!messages.some((message) => this.messages.get(message)?.input)) return undefined;
		return messages.map((message) => this.messages.get(message)?.input?.id ?? null);
	}

	cancel(id: string): CancelInputResult {
		const input = this.pending.get(id);
		if (!input) {
			if (this.response?.inputIds.includes(id)) return "too_late";
			return "not_found";
		}
		if (input.message && !this.agent.removeQueuedMessage(input.message)) return "too_late";
		this.finish(input, { status: "cancelled" });
		return "cancelled";
	}

	cleared(messages: readonly UserMessage[]): void {
		for (const message of messages) {
			const input = this.messages.get(message)?.input;
			if (input) this.finish(input, { status: "cancelled" });
			this.messages.delete(message);
		}
	}

	retire(): void {
		// Selection commits delivery. Let message_start or settled resolve those
		// inputs, even if session replacement races the start of their turn.
		for (const id of this.pending.keys()) this.cancel(id);
	}

	cancelQueued(): void {
		for (const input of this.pending.values()) {
			if (input.message) this.cancel(input.id);
		}
	}

	/** A failed next-turn preparation may strand messages already taken by the agent. */
	settled(): void {
		if (this.pending.size === 0) return;
		const queued = new Set([...this.queued("steer"), ...this.queued("followUp")]);
		for (const input of this.pending.values()) {
			if (input.message && !queued.has(input.message)) this.finish(input, { status: "cancelled" });
		}
	}

	start(message: UserMessage): { queued: boolean; inputId?: string; responseId: string } {
		const record = this.messages.get(message);
		this.messages.delete(message);
		const input = record?.input;
		this.response ??= { responseId: randomUUID(), inputIds: [], hasUntrackedInput: false };
		const response = this.response;
		if (input) {
			response.inputIds.push(input.id);
			this.finish(input, { status: "started", text: contentText(message.content, "") });
		} else {
			response.hasUntrackedInput = true;
		}
		return { queued: record?.queued ?? false, inputId: input?.id, responseId: response.responseId };
	}

	end(status: ResponseEndEvent["status"], errorMessage?: string): ResponseEndEvent | undefined {
		const response = this.response;
		this.response = undefined;
		if (!response?.inputIds.length) return;
		return { type: "response_end", ...response, status, errorMessage };
	}
}

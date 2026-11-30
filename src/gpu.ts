/**
 * A FIFO semaphore for heavy local work on the shared GPU (TTS, transcription,
 * rendering, local LLMs). Jobs wait in line instead of being refused, so a
 * long render and a narration never compete for the same unified memory.
 */
export class GpuLock {
	private active = 0;
	private readonly waiting: {
		resolve: () => void;
		reject: (e: Error) => void;
	}[] = [];
	private readonly slots: number;

	constructor(slots: number) {
		this.slots = Math.max(1, slots);
	}

	get queued(): number {
		return this.waiting.length;
	}

	/** Resolves with a release function once a slot is free; rejects if `signal` aborts first. */
	acquire(signal: AbortSignal): Promise<() => void> {
		if (signal.aborted) return Promise.reject(new Error("cancelled"));
		const grant = () => {
			this.active++;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				this.active--;
				this.waiting.shift()?.resolve();
			};
		};
		if (this.active < this.slots) return Promise.resolve(grant());
		return new Promise((resolve, reject) => {
			const entry = {
				resolve: () => {
					signal.removeEventListener("abort", onAbort);
					resolve(grant());
				},
				reject,
			};
			const onAbort = () => {
				const i = this.waiting.indexOf(entry);
				if (i >= 0) this.waiting.splice(i, 1);
				reject(new Error("cancelled"));
			};
			signal.addEventListener("abort", onAbort, { once: true });
			this.waiting.push(entry);
		});
	}
}

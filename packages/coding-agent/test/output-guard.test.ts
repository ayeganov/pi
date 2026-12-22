import { Console } from "node:console";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { restoreStdout, takeOverStdout } from "../src/core/output-guard.ts";

// Bun's console writes to fd 1 without calling process.stdout.write, so in the
// release binary an extension's console.log reached the JSON and RPC streams.
describe("takeOverStdout", () => {
	const originalLog = console.log;

	afterEach(() => {
		restoreStdout();
		console.log = originalLog;
		vi.restoreAllMocks();
	});

	it("sends console output to stderr when the console writes stdout directly", () => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		console.log = new Console(
			new Writable({
				write(chunk, _encoding, callback) {
					stdout.push(String(chunk));
					callback();
				},
			}),
		).log;
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
			stderr.push(chunk);
			return true;
		}) as typeof process.stderr.write);

		takeOverStdout();
		console.log("diagnostic");
		restoreStdout();
		console.log("after restore");

		expect(stderr).toEqual(["diagnostic\n"]);
		expect(stdout).toEqual(["after restore\n"]);
	});
});

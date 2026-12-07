import type { Model, Provider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

const model: Model<"openai-completions"> = {
	id: "model",
	name: "Model",
	api: "openai-completions",
	provider: "extension",
	baseUrl: "https://example.test/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};

/** An extension provider whose only credential is what `check` reports. */
function createProvider(id: string, check: () => boolean): Provider<"openai-completions"> {
	return {
		id,
		name: id,
		auth: {
			apiKey: {
				name: "API key",
				check: async () => (check() ? { type: "api_key", source: "test" } : undefined),
				resolve: async () => ({ auth: { apiKey: "key" }, source: "test" }),
			},
		},
		getModels: () => [{ ...model, provider: id }],
		stream: () => {
			throw new Error("unused");
		},
		streamSimple: () => {
			throw new Error("unused");
		},
	};
}

function createGate(): { opened: Promise<void>; open(): void } {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

describe("issue #8810 superseded availability refresh", () => {
	let harness: Harness | undefined;
	const state = { configured: false, checks: 0 };

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	/** A runtime that has settled with the "extension" provider registered and not configured. */
	async function createRuntime() {
		state.configured = false;
		harness = await createHarness();
		// A stored credential marks its provider configured as soon as the provider is registered.
		await harness.authStorage.modify("late", async () => ({ type: "api_key", key: "key" }));
		const runtime = harness.session.modelRuntime;
		runtime.registerNativeProvider(
			createProvider(
				"extension",
				countedCheck(() => state.configured),
			),
		);
		await runtime.refresh({ allowNetwork: false });
		await runtime.refresh({ allowNetwork: false });
		return runtime;
	}

	function countedCheck(check: () => boolean): () => boolean {
		return () => {
			state.checks++;
			return check();
		};
	}

	/** Starts a full pass and holds it at the credential store, after it has checked the providers. */
	async function startHeldPass(): Promise<{ done: Promise<readonly Model<string>[]>; release(): void }> {
		if (!harness) throw new Error("no harness");
		const { authStorage, session } = harness;
		const list = authStorage.list;
		const gate = createGate();
		authStorage.list = async (options) => {
			authStorage.list = list;
			await gate.opened;
			return list.call(authStorage, options);
		};
		const checks = state.checks;
		const done = session.modelRuntime.getAvailable();
		await vi.waitFor(() => expect(state.checks).toBeGreaterThan(checks));
		return { done, release: gate.open };
	}

	/** Holds every pass that reaches the credential store from now on. Returns the release. */
	function holdLaterPasses(): () => void {
		if (!harness) throw new Error("no harness");
		const { authStorage } = harness;
		const list = authStorage.list;
		const gate = createGate();
		authStorage.list = async (options) => {
			await gate.opened;
			return list.call(authStorage, options);
		};
		return () => {
			authStorage.list = list;
			gate.open();
		};
	}

	const availableProviders = (models: readonly Model<string>[]) =>
		models.map((entry) => entry.provider).filter((provider) => provider === "extension" || provider === "late");

	it("resolves with its own result while a newer pass is still running", async () => {
		const runtime = await createRuntime();
		expect(runtime.hasConfiguredAuth("extension")).toBe(false);

		state.configured = true;
		const awaited = await startHeldPass();
		const newer = await startHeldPass();

		awaited.release();
		expect(availableProviders(await awaited.done)).toEqual(["extension"]);
		expect(runtime.hasConfiguredAuth("extension")).toBe(true);

		newer.release();
		await newer.done;
		expect(runtime.hasConfiguredAuth("extension")).toBe(true);
	});

	it("does not let an older pass overwrite the result of a newer one", async () => {
		const runtime = await createRuntime();

		const older = await startHeldPass();
		state.configured = true;
		expect(availableProviders(await runtime.getAvailable())).toEqual(["extension"]);

		older.release();
		await older.done;
		expect(runtime.hasConfiguredAuth("extension")).toBe(true);
	});

	it("leaves a provider registered or unregistered while it ran to the next pass", async () => {
		const runtime = await createRuntime();
		state.configured = true;
		await runtime.getAvailable();

		const older = await startHeldPass();
		const releaseLater = holdLaterPasses();
		runtime.registerNativeProvider(
			createProvider(
				"late",
				countedCheck(() => true),
			),
		);
		runtime.unregisterProvider("extension");
		expect(runtime.hasConfiguredAuth("late")).toBe(true);

		older.release();
		await older.done;
		expect(runtime.hasConfiguredAuth("late")).toBe(true);
		expect(runtime.hasConfiguredAuth("extension")).toBe(false);
		expect(availableProviders(runtime.getAvailableSnapshot())).toEqual(["late"]);

		releaseLater();
		await runtime.getAvailable();
		expect(runtime.hasConfiguredAuth("late")).toBe(true);
		expect(availableProviders(runtime.getAvailableSnapshot())).toEqual(["late"]);
	});

	it("does not let a pass that started before a credential change overwrite it", async () => {
		const runtime = await createRuntime();

		const older = await startHeldPass();
		state.configured = true;
		await runtime.refresh({ allowNetwork: false, providers: ["extension"] });
		expect(runtime.hasConfiguredAuth("extension")).toBe(true);

		older.release();
		await older.done;
		expect(runtime.hasConfiguredAuth("extension")).toBe(true);
	});
});

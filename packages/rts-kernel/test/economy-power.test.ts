import {
	BudgetExhaustedError,
	EconomyPowerGovernor,
	PowerOverloadError,
	SqliteStore,
	WorkerWatchdog,
} from "@rts/kernel";
import { describe, expect, it } from "vitest";

describe("EconomyPowerGovernor & WorkerWatchdog", () => {
	it("enforces atomic budget reservations, idempotent settlement, worker share cap, and hard ceiling", () => {
		const store = new SqliteStore(":memory:");
		store.createCampaign(
			{
				v: 1,
				id: "cmp_eco",
				goal: "eco test",
				presetId: "p",
				maxTokens: 1000,
				maxCostUsd: 1.0,
				maxConcurrency: 2,
				defaultProviderId: "deepseek",
				defaultModelId: "deepseek-chat",
				createdAt: new Date().toISOString(),
			},
			"ignored",
		);
		const gov = new EconomyPowerGovernor(store);

		// Worker share 50% => max 500 tokens for worker-a.
		const r1 = gov.reserve({
			campaignId: "cmp_eco",
			workerId: "worker-a",
			sectorId: "sec-1",
			estimatedTokens: 400,
			estimatedCostUsd: 0.4,
			workerSharePct: 50,
		});
		expect(() =>
			gov.reserve({
				campaignId: "cmp_eco",
				workerId: "worker-a",
				sectorId: "sec-1",
				estimatedTokens: 200,
				estimatedCostUsd: 0.2,
				workerSharePct: 50,
			}),
		).toThrow(BudgetExhaustedError);

		// Another worker can still reserve within global campaign ceiling.
		const r2 = gov.reserve({
			campaignId: "cmp_eco",
			workerId: "worker-b",
			sectorId: "sec-2",
			estimatedTokens: 500,
			estimatedCostUsd: 0.5,
			workerSharePct: 70,
		});

		// Global cap blocks a 3rd reservation that exceeds remaining 100 tokens.
		expect(() =>
			gov.reserve({
				campaignId: "cmp_eco",
				workerId: "worker-b",
				sectorId: "sec-2",
				estimatedTokens: 150,
				estimatedCostUsd: 0.1,
			}),
		).toThrow(BudgetExhaustedError);

		// Idempotent settlement frees unused reserved margin.
		gov.settle(r1.reservationId, 250, 0.25);
		gov.settle(r1.reservationId, 999, 9.99); // second settle must be a no-op
		gov.release(r2.reservationId);

		const state = gov.getBudgetState("cmp_eco");
		expect(state.committedTokens).toBe(250);
		expect(state.reservedTokens).toBe(0);
		expect(state.remainingTokens).toBe(750);
		expect(state.committedCostUsd).toBeCloseTo(0.25, 6);
		store.close();
	});

	it("bounds concurrent power slots, tracks lowPower, and throttles RPM", async () => {
		const store = new SqliteStore(":memory:");
		store.createCampaign(
			{
				v: 1,
				id: "cmp_pwr",
				goal: "power test",
				presetId: "p",
				maxTokens: 10000,
				maxCostUsd: 2.0,
				maxConcurrency: 2,
				defaultProviderId: "deepseek",
				defaultModelId: "deepseek-chat",
				createdAt: new Date().toISOString(),
			},
			"ignored",
		);
		const gov = new EconomyPowerGovernor(store, undefined, { maxRpmPerCampaign: 2 });

		const rel1 = await gov.acquirePowerSlot("cmp_pwr");
		expect(gov.getBudgetState("cmp_pwr").lowPower).toBe(false);
		const rel2 = await gov.acquirePowerSlot("cmp_pwr");
		expect(gov.getBudgetState("cmp_pwr").activePowerSlots).toBe(2);
		expect(gov.getBudgetState("cmp_pwr").lowPower).toBe(true);

		let acquiredThird = false;
		const thirdPromise = gov.acquirePowerSlot("cmp_pwr").then((rel) => {
			acquiredThird = true;
			return rel;
		});
		await new Promise((r) => setTimeout(r, 25));
		expect(acquiredThird).toBe(false);

		rel1();
		const rel3 = await thirdPromise;
		expect(acquiredThird).toBe(true);
		rel2();
		rel3();
		expect(gov.getBudgetState("cmp_pwr").activePowerSlots).toBe(0);

		gov.checkRateLimit("cmp_pwr", 100_000);
		gov.checkRateLimit("cmp_pwr", 100_100);
		expect(() => gov.checkRateLimit("cmp_pwr", 100_200)).toThrow(PowerOverloadError);
		store.close();
	});

	it("fires WorkerWatchdog on idle timeout or wall-clock expiration", () => {
		const reasons: string[] = [];
		const wd = new WorkerWatchdog({
			idleTimeoutMs: 100,
			maxRuntimeMs: 500,
			checkIntervalMs: 1000,
			onTrigger: (reason) => reasons.push(reason),
		});
		const start = Date.now();
		wd.touch(start);
		wd.evaluate(start + 50);
		expect(reasons).toEqual([]);
		wd.evaluate(start + 150);
		expect(reasons.length).toBe(1);
		expect(reasons[0]).toContain("idle timeout");
		wd.stop();
	});
});

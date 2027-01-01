import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  type Subscription,
  VatlyClient,
  VatlyInvalidSignatureError,
  VatlyNotFoundError,
  type VatlyWebhookEvent,
} from "@getvatly/sdk";
import { describe, expect, it } from "vitest";
import {
  CustomerAlreadyBoundError,
  type DomainEvent,
  FLUENT_VERSION,
  FluentError,
  IncompleteInformationError,
  type LocalSubscription,
  type Repository,
  Vatly,
  WebhookModeMismatchError,
  type Wiring,
  subscriptionEndsAt,
  subscriptionState,
} from "./index.js";

const secret = "local-test-signing-secret";
const packageVersion = (): string =>
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const now = Math.floor(Date.now() / 1000);
function envelope(eventName: string, object: object, id = crypto.randomUUID()) {
  return JSON.stringify({
    id,
    resource: "webhook_event",
    eventName,
    entityType: "subscription",
    entityId: "sub_1",
    testmode: true,
    createdAt: new Date().toISOString(),
    object,
  });
}
function signature(raw: string) {
  return `t=${now},v1=${createHmac("sha256", secret).update(`${now}.${raw}`).digest("hex")}`;
}
function repo<T extends { id: string }>(): Repository<T> & { all(): T[] } {
  const records = new Map<string, T>();
  return {
    all: () => [...records.values()],
    findByVatlyId: (id) => records.get(id) ?? null,
    store: (data) => {
      if (records.has(data.id)) throw new Error("duplicate");
      records.set(data.id, data);
      return data;
    },
    update: (id, data) => {
      const item = records.get(id);
      if (!item) throw new Error("missing");
      const result = { ...item, ...data };
      records.set(id, result);
      return result;
    },
  };
}
function harness(responses: { status?: number; body?: unknown }[] = []) {
  const requests: { url: string; method: string; body: Record<string, unknown> }[] = [];
  const api = new VatlyClient({
    apiKey: "test_local_fixture_not_a_credential",
    maxRetries: 0,
    fetch: async (input, init) => {
      requests.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : {},
      });
      const response = responses.shift();
      if (!response) throw new Error("Unexpected API request");
      return new Response(response.status === 204 ? null : JSON.stringify(response.body), {
        status: response.status ?? 200,
      });
    },
  });
  const subscriptions = repo<LocalSubscription>();
  const orders = repo<import("./index.js").Stored<import("@getvatly/sdk").Order>>();
  const dispatched: DomainEvent[] = [];
  const processed = new Set<string>();
  const retained: VatlyWebhookEvent[] = [];
  const bindings = new Map<string, string>();
  const wiring: Wiring = {
    api,
    subscriptions,
    orders,
    webhookSecret: secret,
    redirectUrlSuccess: "https://example.com/ok",
    redirectUrlCanceled: "https://example.com/no",
    bindings: {
      bind: (vatly, host) => {
        bindings.set(vatly, host);
      },
      record: () => {},
      hostCustomerIdFor: (id) => bindings.get(id) ?? null,
      vatlyCustomerIdFor: (id) => [...bindings].find(([, host]) => host === id)?.[0] ?? null,
    },
    events: {
      dispatch: (e) => {
        dispatched.push(e);
      },
    },
    webhookCalls: {
      process: async (event, work, kept) => {
        if (processed.has(event.id)) return false;
        await work();
        processed.add(event.id);
        retained.push(kept);
        return true;
      },
    },
  };
  return {
    vatly: new Vatly(wiring),
    wiring,
    subscriptions,
    orders,
    dispatched,
    requests,
    retained,
  };
}
const subscription = {
  id: "sub_1",
  customerId: "customer_1",
  subscriptionPlanId: "old_plan",
  testmode: true,
  quantity: 3,
  name: "Team",
  status: "active",
  endedAt: null,
  canceledAt: null,
  mandate: { method: "card", maskedIdentifier: "4242" },
  cancellationReason: null,
} as Subscription;

describe("fluent public contract", () => {
  it("adds its package token to the SDK client's User-Agent chain", () => {
    const calls: string[] = [];
    const h = harness();
    const api = h.wiring.api as unknown as { addVersionString: (token: string) => void };
    api.addVersionString = (token) => {
      calls.push(token);
    };
    new Vatly(h.wiring);
    expect(calls).toEqual([`getvatly/fluent/${FLUENT_VERSION}`]);
  });

  it("reports the version in package.json", () => {
    expect(FLUENT_VERSION).toBe(packageVersion());
  });

  it("builds reusable subscription checkouts without accumulating products", async () => {
    const first = {
      id: "a",
      links: {
        checkoutUrl: { href: "https://checkout.example.com/a" },
        self: { href: "https://api.example.com/checkouts/a" },
      },
    };
    const second = {
      id: "b",
      links: { checkoutUrl: { href: "https://checkout.example.com/b" } },
    };
    const h = harness([{ body: first }, { body: second }]);
    const builder = h.vatly
      .subscribe({ vatlyId: "customer_1" })
      .toPlan("plan_1")
      .withQuantity(3)
      .withLocale("de_AT")
      .withTrialEndsAt(new Date(86_400_001), 0)
      .withMetadata({ host: "host_1" })
      .withBillingAddress({ country: "NL" })
      .inTestmode();
    const checkoutA = await builder.create();
    const checkoutB = await builder.create();
    expect(checkoutA.getUrl()).toBe("https://checkout.example.com/a");
    expect(checkoutB.getUrl()).toBe("https://checkout.example.com/b");
    expect(checkoutA).toMatchObject(first);
    expect(checkoutB).toMatchObject(second);
    expect(h.requests.map((r) => r.body.products)).toEqual([
      [{ id: "plan_1", quantity: 3, trialDays: 2 }],
      [{ id: "plan_1", quantity: 3, trialDays: 2 }],
    ]);
    expect(h.requests[0]!.body).toMatchObject({
      customerId: "customer_1",
      locale: "de_AT",
      metadata: { host: "host_1" },
      billingAddress: { country: "NL" },
    });
    expect(h.requests[0]!.body).not.toHaveProperty("testmode");
    expect(() => builder.inLiveMode()).toThrow(/mode/);
  });
  it("sends discount helpers as checkout discounts, appending in order", async () => {
    const body = {
      id: "checkout_discount",
      links: { checkoutUrl: { href: "https://checkout.example.com/d" } },
    };
    const h = harness([{ body }, { body }]);
    await h.vatly
      .subscribe({ vatlyId: "customer_1" })
      .toPlan("plan_1")
      .withTrialDays(14)
      .withAmountDiscount("10.00", "Launch")
      .create();
    await h.vatly
      .checkoutBuilder()
      .withItems([{ id: "product_1" }])
      .withPercentageDiscount("12.5")
      .create();
    expect(h.requests[0]!.body.discounts).toEqual([
      { description: "Launch", amount: { value: "10.00", currency: "EUR" } },
    ]);
    expect(h.requests[0]!.body.products).toEqual([{ id: "plan_1", quantity: 1, trialDays: 14 }]);
    expect(h.requests[1]!.body.discounts).toEqual([{ percentage: "12.5" }]);
    expect(h.vatly.checkoutBuilder().payload()).not.toHaveProperty("discounts");
    const two = h.vatly
      .checkoutBuilder()
      .withPercentageDiscount(10)
      .withAmountDiscount({ value: "5.00", currency: "EUR" });
    expect(two.payload().discounts).toEqual([
      { percentage: 10 },
      { amount: { value: "5.00", currency: "EUR" } },
    ]);
    expect(two.payload({ discounts: [{ percentage: 20 }] }).discounts).toEqual([
      { percentage: 20 },
    ]);
  });
  it("exposes the hosted URL and API fields on one-off checkouts too", async () => {
    const body = {
      id: "checkout_one_off",
      customerId: null,
      links: {
        checkoutUrl: { href: "https://checkout.example.com/one-off" },
        self: { href: "https://api.example.com/checkouts/one-off" },
      },
    };
    const h = harness([{ body }]);
    const checkout = await h.vatly
      .checkoutBuilder()
      .withItems([{ id: "product_1" }])
      .create();
    expect(checkout.getUrl()).toBe("https://checkout.example.com/one-off");
    expect(checkout).toMatchObject(body);
    expect(h.requests[0]!.body.products).toEqual([{ id: "product_1" }]);
  });
  it("rejects missing products, redirects, invalid quantity and nonfuture trials before sending", () => {
    const h = harness();
    expect(() => h.vatly.checkoutBuilder().create()).toThrow(/product/);
    expect(() => h.vatly.subscribe().withQuantity(1.1)).toThrow(/integer/);
    expect(() => h.vatly.subscribe().withTrialEndsAt(new Date(0), 0)).toThrow(/Trial/);
    expect(() =>
      h.vatly
        .checkoutBuilder()
        .withItems([{ id: "one_off" }])
        .withRedirectUrlSuccess("")
        .create(),
    ).toThrow(/redirect/);
    expect(h.requests).toHaveLength(0);
  });
  it("rejects metadata outside the API limits before sending and accepts it at the limits", async () => {
    const h = harness([{ body: { id: "checkout_1", links: { checkoutUrl: { href: "u" } } } }]);
    const checkout = (metadata: unknown) =>
      h.vatly
        .checkoutBuilder()
        .withItems([{ id: "product_1" }])
        .withMetadata(metadata as Record<string, string>);
    const keys = (n: number) => Object.fromEntries([...Array(n)].map((_, i) => [`k${i}`, "v"]));
    expect(() => checkout({ count: 1 }).create()).toThrow(/must be a string/);
    expect(() => checkout({ ["k".repeat(41)]: "v" }).create()).toThrow(/40 characters/);
    expect(() => checkout({ note: "v".repeat(501) }).create()).toThrow(/500 characters/);
    expect(() => checkout(keys(51)).create()).toThrow(/50 keys/);
    await expect(
      h.vatly.customers.createUnattributed(
        { email: "a@b.com" },
        { metadata: { n: 1 } as unknown as Record<string, string> },
      ),
    ).rejects.toThrow(/must be a string/);
    expect(h.requests).toHaveLength(0);
    const atLimit = { ...keys(49), ["k".repeat(40)]: "v".repeat(500) };
    await checkout(atLimit).create();
    expect(h.requests[0]!.body.metadata).toEqual(atLimit);
  });
  it("preserves explicit null identity updates and refreshes memoized handles", async () => {
    const h = harness([
      { body: { id: "c", name: "Before", email: "a@b.com" } },
      { body: { id: "c", name: null, email: "a@b.com" } },
    ]);
    const customer = h.vatly.customer("c");
    expect(await customer.name()).toBe("Before");
    expect(await customer.email()).toBe("a@b.com");
    await customer.update({ name: null });
    expect(await customer.identity()).toEqual({ name: null, email: "a@b.com" });
    expect(h.requests).toHaveLength(2);
    expect(h.requests[1]!.body).toEqual({ name: null });
  });
  it("binds both identities and rejects cross-host and cross-Vatly attribution", async () => {
    const h = harness([{ body: { id: "c", email: "a@b.com" } }]);
    await h.vatly.customers.createFor("host", { email: "a@b.com" });
    await h.vatly.customers.attribute("c", "host");
    await expect(h.vatly.customers.attribute("other", "host")).rejects.toMatchObject({
      name: "CustomerAlreadyBoundError",
      hostCustomerId: "host",
      attemptedVatlyCustomerId: "other",
      existingVatlyCustomerId: "c",
      existingHostCustomerId: null,
    });
    await expect(h.vatly.customers.attribute("c", "other-host")).rejects.toMatchObject({
      hostCustomerId: "other-host",
      attemptedVatlyCustomerId: "c",
      existingVatlyCustomerId: null,
      existingHostCustomerId: "host",
    });
    const error = await h.vatly.customers.createFor("host", { email: "a@b.com" }).catch((e) => e);
    expect(error).toBeInstanceOf(CustomerAlreadyBoundError);
    expect(error).toBeInstanceOf(FluentError);
    expect(error).toMatchObject({ attemptedVatlyCustomerId: null, existingVatlyCustomerId: "c" });
  });
  it("acts on a subscription by id alone and saves the API's answer locally", async () => {
    const h = harness([
      { status: 204 },
      {
        body: {
          ...subscription,
          status: "on_grace_period",
          canceledAt: "2026-12-29T00:00:00Z",
          renewedUntil: "2027-01-29T00:00:00Z",
        },
      },
    ]);
    h.subscriptions.store({ ...subscription, hostCustomerId: null, endsAt: null });
    const handle = h.vatly.subscription("sub_1");
    expect(handle.model()).toBeNull();
    expect(() => handle.state()).toThrow(IncompleteInformationError);
    await handle.cancel();
    expect(new URL(h.requests[0]!.url).pathname).toBe("/v1/subscriptions/sub_1");
    const synced = await handle.sync();
    expect(synced.model()?.endsAt).toBe("2027-01-29T00:00:00Z");
    expect(synced.state(Date.parse("2027-01-01")).onGracePeriod).toBe(true);
  });
  it("names the missing billing redirect and the missing wiring in typed errors", async () => {
    const h = harness();
    h.wiring.redirectUrlCanceled = undefined;
    const record = { ...subscription, hostCustomerId: null, endsAt: null };
    await expect(h.vatly.subscription(record).updateBilling()).rejects.toMatchObject({
      name: "IncompleteInformationError",
      fields: ["redirectUrlCanceled"],
    });
    h.wiring.webhookCalls = undefined;
    expect(() => h.vatly.webhookProcessor()).toThrow(
      expect.objectContaining({ name: "IncompleteWiringError", dependency: "webhookCalls" }),
    );
  });
  it("forwards the server email filter across pages rather than normalizing locally", async () => {
    const h = harness([
      {
        body: { data: [{ id: "c1" }], links: { next: { href: "/v1/customers?startingAfter=c1" } } },
      },
      { body: { data: [{ id: "c2" }], links: { next: null } } },
    ]);
    const ids = [];
    for await (const c of h.vatly.customers.findByEmail("büyer+demo@example.com")) ids.push(c.id);
    expect(ids).toEqual(["c1", "c2"]);
    expect(
      h.requests.every(
        (r) => new URL(r.url).searchParams.get("email") === "büyer+demo@example.com",
      ),
    ).toBe(true);
  });
  it("only converts checkout 404 to an absent identity; preserves SDK errors", async () => {
    const h = harness([
      { status: 404, body: {} },
      { status: 403, body: {} },
      { status: 404, body: {} },
    ]);
    expect(await h.vatly.customerIdFromCheckout("missing")).toBeNull();
    await expect(h.vatly.customerIdFromCheckout("forbidden")).rejects.toMatchObject({
      status: 403,
    });
    await expect(h.vatly.api.customers.get("missing")).rejects.toBeInstanceOf(VatlyNotFoundError);
  });
  it("applies swap intentions, leaves scheduled local plan unchanged, and clears resumed endsAt", async () => {
    const h = harness([
      { body: subscription },
      { body: { ...subscription, subscriptionPlanId: "new" } },
      { body: subscription },
      { status: 204 },
    ]);
    const record = { ...subscription, hostCustomerId: null, endsAt: "2030-01-01" };
    h.subscriptions.store(record);
    const handle = h.vatly.subscription(record);
    await handle.swap("new");
    expect(handle.model().subscriptionPlanId).toBe("old_plan");
    await handle.swapWithoutCharge("new");
    expect(h.requests[1]!.body).toEqual({
      subscriptionPlanId: "new",
      applyImmediately: true,
      prorationCharge: false,
    });
    await handle.resume();
    expect(handle.state().recurring).toBe(true);
    await handle.cancel({ immediately: true });
    expect(new URL(h.requests[3]!.url).searchParams.get("immediately")).toBe("1");
  });
  it.each([null, "2030-01-01T00:00:00Z", "2020-01-01T00:00:00Z"])(
    "matches PHP endsAt semantics for %s",
    (endsAt) => {
      const state = subscriptionState(endsAt, Date.parse("2025-01-01"));
      expect(state.active).toBe(endsAt !== "2020-01-01T00:00:00Z");
      expect(state.recurring).toBe(endsAt === null);
      expect(state.ended).toBe(endsAt === "2020-01-01T00:00:00Z");
    },
  );
  it("reads reversal progress without changing paid status or losing decimal precision", async () => {
    const h = harness([
      {
        body: {
          id: "o",
          status: "paid",
          reversedSubtotal: { value: "1.23", currency: "EUR" },
          refundableSubtotal: { value: "98.77", currency: "EUR" },
          links: { customerInvoice: null },
        },
      },
    ]);
    const order = h.vatly.order("o");
    expect(await order.reversedSubtotal()).toBe(123n);
    expect(await order.isPartiallyReversed()).toBe(true);
    expect((await order.model()).status).toBe("paid");
    expect(h.requests).toHaveLength(1);
  });
  it("reads order discounts and sums their amounts excluding taxes", async () => {
    const discount = (id: string, value: string, discountType: string | null) => ({
      id,
      description: null,
      discountType,
      percentage: discountType === "percentage" ? "20.00" : null,
      amount: { value, currency: "USD" },
    });
    const discounts = [
      discount("discount_1", "8.26", "percentage"),
      discount("discount_2", "0.05", "some_future_type"),
    ];
    const h = harness([{ body: { id: "o", discounts } }, { body: { id: "p", discounts: [] } }]);
    const order = h.vatly.order("o");
    expect(await order.discounts()).toEqual(discounts);
    expect(await order.hasDiscount()).toBe(true);
    expect(await order.discountAmount()).toBe(831n);
    const plain = h.vatly.order("p");
    expect(await plain.hasDiscount()).toBe(false);
    expect(await plain.discountAmount()).toBe(0n);
    expect(h.requests).toHaveLength(2);
  });
});

describe("signed webhook processing", () => {
  it("retains future events through dispatch, retries failed retention, and deduplicates success", async () => {
    const h = harness();
    let fail = true;
    h.wiring.events = {
      dispatch: (event) => {
        if (fail) throw new Error("triage storage unavailable");
        h.dispatched.push(event);
      },
    };
    const raw = envelope("subscription.started.v2", subscription);
    const processor = h.vatly.webhookProcessor();
    await expect(processor.handle(raw, "t=0,v1=bad")).rejects.toThrow();
    expect(h.dispatched).toHaveLength(0);
    await expect(processor.handle(raw, signature(raw))).rejects.toThrow("triage storage");
    fail = false;
    expect(await processor.handle(raw, signature(raw))).toBe(true);
    expect(await processor.handle(raw, signature(raw))).toBe(false);
    expect(h.dispatched).toHaveLength(1);
    expect(h.dispatched[0]).toMatchObject({
      known: false,
      eventName: "subscription.started.v2",
      object: subscription,
    });
    expect(h.subscriptions.all()).toHaveLength(0);
    expect(h.orders.all()).toHaveLength(0);
    expect(h.requests).toHaveLength(0);
  });

  it("refuses a webhook for the other mode than the API key before storing anything", async () => {
    const h = harness();
    let claimed = false;
    h.wiring.webhookCalls = {
      process: async () => {
        claimed = true;
        return true;
      },
    };
    const raw = JSON.stringify({
      ...JSON.parse(envelope("subscription.started", subscription)),
      testmode: false,
    });
    const error = await h.vatly
      .webhookProcessor()
      .handle(raw, signature(raw))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WebhookModeMismatchError);
    expect(error).toBeInstanceOf(VatlyInvalidSignatureError);
    expect((error as WebhookModeMismatchError).webhookTestmode).toBe(false);
    expect((error as Error).message).toBe(
      "This Vatly webhook is for live mode, but the API key is for test mode.",
    );
    expect(claimed).toBe(false);
    expect(h.subscriptions.all()).toHaveLength(0);
    expect(h.dispatched).toHaveLength(0);
  });

  it("stores refund metadata, as null when an older delivery omits it", async () => {
    const h = harness();
    const refunds = repo<import("./index.js").Stored<import("@getvatly/sdk").Refund>>();
    h.wiring.refunds = { ...refunds, listForOrder: () => [], listForCustomer: () => [] };
    const refund = {
      id: "refund_1",
      orderId: "order_1",
      customerId: "customer_1",
      status: "completed",
    };
    for (const [eventName, object] of [
      ["refund.completed", refund],
      ["refund.completed", { ...refund, id: "refund_2", metadata: { reason: "dup" } }],
    ] as const) {
      const raw = envelope(eventName, object);
      expect(await h.vatly.webhookProcessor().handle(raw, signature(raw))).toBe(true);
    }
    expect(refunds.all().map((r) => [r.id, r.metadata])).toEqual([
      ["refund_1", null],
      ["refund_2", { reason: "dup" }],
    ]);
  });

  it("persists paid order lines with their subscription links", async () => {
    const h = harness();
    const line = (id: string, relatedResources: unknown) => ({
      id,
      resource: "orderline",
      productType: "subscription_plan",
      productId: "subscription_plan_1",
      relatedResources,
    });
    const order = {
      id: "order_1",
      customerId: "customer_1",
      status: "paid",
      lines: [
        line("line_signup", { subscriptionId: "sub_1" }),
        line("line_unresolved", { subscriptionId: null }),
        { ...line("line_one_off", null), productType: "one_off_product" },
      ],
    };
    const raw = envelope("order.paid", order);
    expect(await h.vatly.webhookProcessor().handle(raw, signature(raw))).toBe(true);
    const [stored] = h.orders.all();
    expect(stored?.lines.map((l) => l.relatedResources?.subscriptionId ?? null)).toEqual([
      "sub_1",
      null,
      null,
    ]);
    expect(stored?.lines[2]?.relatedResources).toBeNull();
    expect(stored?.discounts).toEqual([]);
    expect(stored?.lines.map((l) => l.discounts)).toEqual([[], [], []]);
    expect(h.dispatched.map((e) => e.eventName)).toEqual(["local.order_created", "order.paid"]);
  });

  it("hands the webhook-call log a copy without personal data, and reactions the real data", async () => {
    const h = harness();
    const customerDetails = {
      name: "Ada Lovelace",
      email: "ada@example.com",
      companyName: null,
      address: { line1: "Main St 1", city: "Amsterdam", country: "NL" },
      taxIds: ["NL123456789B01"],
    };
    const order = {
      id: "order_3",
      customerId: "customer_1",
      status: "paid",
      customerDetails,
      mandate: { method: "card", maskedIdentifier: "4242", expiresAt: null },
      total: { value: "12.10", currency: "EUR" },
      lines: [],
    };
    const raw = envelope("order.paid", order);
    await h.vatly.webhookProcessor().handle(raw, signature(raw));
    const [retained] = h.retained;
    expect(retained?.id).toBe(JSON.parse(raw).id);
    expect(retained?.object).toMatchObject({
      id: "order_3",
      customerId: "customer_1",
      total: { value: "12.10", currency: "EUR" },
      customerDetails: {
        name: "[redacted]",
        email: "[redacted]",
        companyName: null,
        address: { line1: "[redacted]", city: "[redacted]", country: "[redacted]" },
        taxIds: ["[redacted]"],
      },
      mandate: { method: "[redacted]", maskedIdentifier: "[redacted]", expiresAt: null },
    });
    expect(h.orders.all()[0]).toMatchObject({ customerDetails, mandate: order.mandate });
    expect(h.dispatched.at(-1)?.object).toMatchObject({ customerDetails });
  });

  it("redacts a customer's own email and name in the log, and keeps a plan's name", async () => {
    const h = harness();
    const customer = {
      id: "customer_1",
      resource: "customer",
      email: "jane@example.com",
      name: "Jane Doe",
      newsletterConsent: { locale: "en", text: "Send me product news" },
    };
    const plan = { id: "subscription_plan_1", resource: "subscription_plan", name: "Pro" };
    for (const [eventName, object] of [
      ["customer.newsletter_consent_given", customer],
      ["subscription_plan.archived", plan],
    ] as const) {
      const raw = envelope(eventName, object);
      await h.vatly.webhookProcessor().handle(raw, signature(raw));
    }
    expect(h.retained.map((e) => e.object)).toEqual([
      { ...customer, email: "[redacted]", name: "[redacted]" },
      plan,
    ]);
    expect(h.dispatched.map((e) => e.object)).toEqual([customer, plan]);
  });

  it("stores a completed chargeback like a received one", async () => {
    const h = harness();
    const chargebacks = repo<import("./index.js").Stored<import("@getvatly/sdk").Chargeback>>();
    h.wiring.chargebacks = { ...chargebacks, listForOrder: () => [], listForCustomer: () => [] };
    const chargeback = {
      id: "chargeback_1",
      orderId: "order_1",
      customerId: null,
      status: "received",
    };
    for (const [eventName, object] of [
      ["order.chargeback_received", chargeback],
      ["order.chargeback_completed", { ...chargeback, status: "completed" }],
    ] as const) {
      const raw = envelope(eventName, object);
      expect(await h.vatly.webhookProcessor().handle(raw, signature(raw))).toBe(true);
    }
    expect(chargebacks.all().map((c) => [c.id, c.status])).toEqual([["chargeback_1", "completed"]]);
  });

  it("stores signed order and line discounts as delivered, unknown types included", async () => {
    const h = harness();
    const discount = {
      id: "discount_1",
      description: "Launch",
      discountType: "coupon_bundle",
      percentage: null,
      amount: { value: "8.26", currency: "EUR" },
    };
    const order = {
      id: "order_2",
      customerId: null,
      status: "paid",
      discounts: [discount],
      lines: [
        { id: "line_1", resource: "orderline", relatedResources: null, discounts: [discount] },
      ],
    };
    const raw = envelope("order.paid", order);
    await h.vatly.webhookProcessor().handle(raw, signature(raw));
    const [stored] = h.orders.all();
    expect(stored?.discounts).toEqual([discount]);
    expect(stored?.lines[0]?.discounts).toEqual([discount]);
  });

  it("verifies before touching state, persists signed data, deduplicates, and dispatches after reactions", async () => {
    const h = harness();
    const raw = envelope("subscription.started", subscription);
    const processor = h.vatly.webhookProcessor();
    await expect(processor.handle(raw, "t=0,v1=bad")).rejects.toThrow();
    expect(h.subscriptions.all()).toHaveLength(0);
    expect(await processor.handle(raw, signature(raw))).toBe(true);
    expect(await processor.handle(raw, signature(raw))).toBe(false);
    expect(h.subscriptions.all()).toHaveLength(1);
    expect(h.dispatched.map((e) => e.eventName)).toEqual([
      "local.subscription_created",
      "subscription.started",
    ]);
    expect(h.requests).toHaveLength(0);
  });
  it("leaves scheduled updates untouched, handles grace completion without a cancellation, and resume clears the end", async () => {
    const h = harness();
    const send = async (name: string, object: object) => {
      const raw = envelope(name, object);
      await h.vatly.webhookProcessor().handle(raw, signature(raw));
    };
    await send("subscription.updated", subscription); // find-or-skip
    expect(h.subscriptions.all()).toHaveLength(0);
    await send("subscription.started", subscription);
    await send("subscription.update_scheduled", { ...subscription, subscriptionPlanId: "future" });
    expect(h.subscriptions.all()[0]!.subscriptionPlanId).toBe("old_plan");
    await send("subscription.cancellation_grace_period_completed", {
      ...subscription,
      endedAt: "2025-01-01",
      status: "canceled",
    });
    expect(h.subscriptions.all()[0]!.endsAt).toBe("2025-01-01");
    await send("subscription.resumed", subscription);
    expect(h.subscriptions.all()[0]!.endsAt).toBeNull();
  });
  it("does not wipe an existing mandate on a sparse billing webhook; explicit sync reconciles removal", async () => {
    const h = harness([{ body: { ...subscription, mandate: null } }]);
    const local = { ...subscription, endsAt: null, hostCustomerId: null };
    h.subscriptions.store(local);
    const raw = envelope("subscription.billing_updated", { ...subscription, mandate: null });
    await h.vatly.webhookProcessor().handle(raw, signature(raw));
    expect(h.subscriptions.all()[0]!.mandate).toEqual(subscription.mandate);
    await h.vatly.subscription(h.subscriptions.all()[0]!).sync();
    expect(h.subscriptions.all()[0]!.mandate).toBeNull();
  });
  it("keeps a grace-period subscription valid until the paid period ends, not the cancellation time", async () => {
    const h = harness([
      {
        body: {
          ...subscription,
          status: "on_grace_period",
          canceledAt: "2026-12-29T15:46:50Z",
          renewedUntil: "2027-01-28T00:00:00Z",
          nextRenewalAt: null,
        },
      },
    ]);
    const send = async (name: string, object: object) => {
      const raw = envelope(name, object);
      await h.vatly.webhookProcessor().handle(raw, signature(raw));
    };
    await send("subscription.started", { ...subscription, nextRenewalAt: "2027-02-28T00:00:00Z" });
    // The shape Vatly sends during a grace period: no endedAt and no renewedUntil.
    await send("subscription.canceled_with_grace_period", {
      ...subscription,
      status: "on_grace_period",
      canceledAt: "2026-12-29T15:46:50Z",
      cancellationReason: "requested_by_customer",
      endedAt: null,
      renewedUntil: null,
      nextRenewalAt: "2027-02-28T00:00:00Z",
    });
    const local = h.subscriptions.all()[0]!;
    expect(local.endsAt).toBe("2027-02-28T00:00:00Z");
    expect(local.cancellationReason).toBe("requested_by_customer");
    const state = h.vatly.subscription(local).state(Date.parse("2027-01-15T00:00:00Z"));
    expect(state).toMatchObject({ onGracePeriod: true, valid: true, ended: false });
    // sync() prefers renewedUntil, the end of the period already paid for.
    const synced = await h.vatly.subscription(local).sync();
    expect(synced.model().endsAt).toBe("2027-01-28T00:00:00Z");
  });
  it("never lets an old or retried snapshot give an ended subscription its access back", async () => {
    const h = harness();
    const send = async (name: string, object: object) => {
      const raw = envelope(name, object);
      await h.vatly.webhookProcessor().handle(raw, signature(raw));
    };
    await send("subscription.started", subscription);
    await send("subscription.canceled_with_grace_period", {
      ...subscription,
      status: "on_grace_period",
      canceledAt: "2026-12-29T00:00:00Z",
      cancellationReason: "requested_by_customer",
      nextRenewalAt: "2027-02-28T00:00:00Z",
    });
    // Retried deliveries signed before the cancellation.
    await send("subscription.updated", { ...subscription, quantity: 4 });
    await send("subscription.started", subscription);
    expect(h.subscriptions.all()[0]).toMatchObject({
      quantity: 3,
      endsAt: "2027-02-28T00:00:00Z",
      canceledAt: "2026-12-29T00:00:00Z",
      cancellationReason: "requested_by_customer",
    });
    await send("subscription.cancellation_grace_period_completed", {
      ...subscription,
      status: "canceled",
      canceledAt: "2026-12-29T00:00:00Z",
      endedAt: "2027-02-28T00:00:00Z",
    });
    await send("subscription.updated", subscription);
    const local = h.subscriptions.all()[0]!;
    expect(local.endsAt).toBe("2027-02-28T00:00:00Z");
    expect(h.vatly.subscription(local).state(Date.parse("2027-06-01")).valid).toBe(false);
    // Only a resume clears the cancellation.
    await send("subscription.resumed", subscription);
    expect(h.subscriptions.all()[0]).toMatchObject({ endsAt: null, canceledAt: null });
  });
  it("never lets an old snapshot from a grace period cancel a resumed subscription", async () => {
    const h = harness();
    const send = async (name: string, object: object) => {
      const raw = envelope(name, object);
      await h.vatly.webhookProcessor().handle(raw, signature(raw));
    };
    const grace = {
      ...subscription,
      status: "on_grace_period",
      canceledAt: "2027-01-02T00:00:00Z",
      cancellationReason: "requested_by_customer",
      renewedUntil: "2027-02-01T00:00:00Z",
    };
    await send("subscription.started", subscription);
    await send("subscription.canceled_with_grace_period", grace);
    await send("subscription.resumed", { ...subscription, renewedUntil: "2027-02-01T00:00:00Z" });
    // A retried delivery signed during the grace period, then the next renewal.
    await send("subscription.billing_updated", grace);
    await send("subscription.updated", { ...subscription, renewedUntil: "2027-03-01T00:00:00Z" });
    const local = h.subscriptions.all()[0]!;
    expect(local).toMatchObject({ endsAt: null, canceledAt: null, cancellationReason: null });
    expect(h.vatly.subscription(local).state(Date.parse("2027-04-01")).valid).toBe(true);
  });
  it("ends a canceled subscription without an end time when it was canceled, not at the period end", () => {
    expect(
      subscriptionEndsAt({
        status: "canceled",
        endedAt: null,
        canceledAt: "2026-12-29T00:00:00Z",
        renewedUntil: "2027-02-01T00:00:00Z",
        nextRenewalAt: "2027-02-01T00:00:00Z",
      }),
    ).toBe("2026-12-29T00:00:00Z");
  });
  it("acts by id on a subscription that is not stored yet without failing after the API call", async () => {
    const h = harness([{ body: subscription }, { body: subscription }]);
    const open = (recordOrId: LocalSubscription | string) => h.vatly.subscription(recordOrId);
    const handle = await open("sub_1").sync();
    const model: LocalSubscription | null = handle.model();
    // @ts-expect-error An id handle's model can be null, even after sync().
    const notNull: LocalSubscription = (await h.vatly.subscription("sub_1").sync()).model();
    expect([model, notNull]).toEqual([null, null]);
    expect(h.subscriptions.all()).toHaveLength(0);
  });
  it("stores every field of each signed subscription snapshot, not only plan and status", async () => {
    const h = harness();
    const send = async (name: string, object: object) => {
      const raw = envelope(name, object);
      await h.vatly.webhookProcessor().handle(raw, signature(raw));
    };
    await send("subscription.started", {
      ...subscription,
      status: "trial",
      trialUntil: "2027-01-10T00:00:00Z",
      nextRenewalAt: "2027-01-10T00:00:00Z",
    });
    await send("subscription.updated", {
      ...subscription,
      trialUntil: null,
      renewedUntil: "2027-02-10T00:00:00Z",
      nextRenewalAt: "2027-02-10T00:00:00Z",
    });
    expect(h.subscriptions.all()[0]).toMatchObject({
      status: "active",
      trialUntil: null,
      renewedUntil: "2027-02-10T00:00:00Z",
      nextRenewalAt: "2027-02-10T00:00:00Z",
      endsAt: null,
      hostCustomerId: null,
    });
  });
  it("refuses every delivery without storing anything while the webhook secret is missing or blank", async () => {
    for (const webhookSecret of [undefined, "", "   ", [], ["ok", " "]] as const) {
      const h = harness();
      h.wiring.webhookSecret = webhookSecret;
      const raw = envelope("subscription.started", subscription);
      await expect(h.vatly.webhookProcessor().handle(raw, signature(raw))).rejects.toBeInstanceOf(
        VatlyInvalidSignatureError,
      );
      expect(h.subscriptions.all()).toHaveLength(0);
      expect(h.retained).toHaveLength(0);
    }
  });
  it("retries failed reactions instead of marking the delivery complete", async () => {
    const h = harness();
    let fail = true;
    h.wiring.additionalWebhookReactions = [
      {
        supports: () => true,
        handle: () => {
          if (fail) throw new Error("retry");
        },
      },
    ];
    const raw = envelope("checkout.paid", { id: "checkout_1" });
    await expect(h.vatly.webhookProcessor().handle(raw, signature(raw))).rejects.toThrow("retry");
    fail = false;
    expect(await h.vatly.webhookProcessor().handle(raw, signature(raw))).toBe(true);
    expect(h.dispatched).toHaveLength(1);
  });
});

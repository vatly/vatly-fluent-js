import {
  type Chargeback,
  type KnownWebhookEvent,
  type Order,
  type RawBody,
  type Refund,
  type Subscription,
  VatlyInvalidSignatureError,
  type VerifyOptions,
  constructWebhookEvent,
} from "@getvatly/sdk";
import {
  type LocalSubscription,
  type Repository,
  type Stored,
  type Wiring,
  redactWebhookEvent,
  required,
  subscriptionEndsAt,
} from "./contracts.js";

/**
 * A correctly signed webhook for the other mode than the API key: a test-mode
 * event while the key is live, or the reverse. It is refused before anything is
 * stored. It extends `VatlyInvalidSignatureError`, so handlers that catch that
 * refuse it too.
 */
export class WebhookModeMismatchError extends VatlyInvalidSignatureError {
  override name = "WebhookModeMismatchError";
  constructor(readonly webhookTestmode: boolean) {
    const webhookMode = webhookTestmode ? "test" : "live";
    const keyMode = webhookTestmode ? "live" : "test";
    super(`This Vatly webhook is for ${webhookMode} mode, but the API key is for ${keyMode} mode.`);
  }
}

/** A missing, empty or blank secret, or a list holding one, counts as not configured. */
function configuredSecret(secret: Wiring["webhookSecret"]): string | readonly string[] {
  const secrets = typeof secret === "string" ? [secret] : (secret ?? []);
  return secrets.length > 0 && secrets.every((s) => typeof s === "string" && s.trim() !== "")
    ? (secret ?? [])
    : [];
}

/** Signed snapshots are authoritative; processing does not make follow-up API requests. */
export class WebhookProcessor {
  constructor(private readonly wiring: Wiring) {
    required(wiring.webhookCalls, "webhookCalls");
  }
  /**
   * A missing or blank `webhookSecret` refuses every delivery at this point, so the
   * route can answer 503 and Vatly retries once it is set. From `@getvatly/sdk` 1.0
   * the error is `VatlyWebhookSecretNotConfiguredError`, a `VatlyInvalidSignatureError`.
   */
  async handle(raw: RawBody, signature: string | null, options?: VerifyOptions) {
    const event = await constructWebhookEvent(
      raw,
      signature,
      configuredSecret(this.wiring.webhookSecret),
      options,
    );
    if (event.testmode !== (this.wiring.api.mode === "test"))
      throw new WebhookModeMismatchError(event.testmode);
    return required(this.wiring.webhookCalls, "webhookCalls").process(
      event,
      async () => {
        // @getvatly/sdk before 1.0 delivers order.chargeback_completed as an
        // unknown event, so match its name to store it with either version.
        if (event.eventName === "order.chargeback_completed")
          await this.storeChargeback(event.object as Chargeback);
        else if (event.known) await this.react(event);
        for (const reaction of this.wiring.additionalWebhookReactions ?? [])
          if (reaction.supports(event)) await reaction.handle(event);
        await this.wiring.events?.dispatch(event);
      },
      redactWebhookEvent(event),
    );
  }
  async handleRequest(request: Request, options?: VerifyOptions) {
    return this.handle(await request.text(), request.headers.get("Vatly-Signature"), options);
  }
  private async owner(customerId: string | null): Promise<string | null> {
    if (!customerId || !this.wiring.bindings) return null;
    await this.wiring.bindings.record(customerId);
    return this.wiring.bindings.hostCustomerIdFor(customerId);
  }
  private async persist<T extends { id: string; customerId: string | null }>(
    repository: Repository<Stored<T>>,
    object: T,
  ) {
    const existing = await repository.findByVatlyId(object.id);
    if (existing)
      return {
        created: false,
        record: await repository.update(object.id, {
          ...object,
          hostCustomerId: existing.hostCustomerId,
        }),
      };
    const record = await repository.store({
      ...object,
      hostCustomerId: await this.owner(object.customerId),
    });
    return { created: record !== null, record };
  }
  private async storeChargeback(chargeback: Chargeback) {
    if (this.wiring.chargebacks)
      await this.persist<Chargeback>(this.wiring.chargebacks, chargeback);
  }
  private async react(event: KnownWebhookEvent): Promise<void> {
    switch (event.eventName) {
      case "subscription.started": {
        if (!this.wiring.subscriptions) break;
        const s = event.object;
        const existing = await this.wiring.subscriptions.findByVatlyId(s.id);
        if (existing) {
          await this.wiring.subscriptions.update(s.id, this.subscriptionFields(s, false));
        } else {
          const record = await this.wiring.subscriptions.store({
            ...s,
            endsAt: subscriptionEndsAt(s),
            hostCustomerId: await this.owner(s.customerId),
          });
          if (record)
            await this.wiring.events?.dispatch({
              known: true,
              eventName: "local.subscription_created",
              object: record,
            });
        }
        break;
      }
      case "subscription.updated":
      case "subscription.billing_updated":
      case "subscription.resumed":
      case "subscription.canceled_immediately":
      case "subscription.canceled_with_grace_period":
      case "subscription.canceled_for_nonpayment":
      case "subscription.cancellation_grace_period_completed": {
        const repository = this.wiring.subscriptions;
        const s = event.object;
        if (!repository || !(await repository.findByVatlyId(s.id))) break;
        if (event.eventName === "subscription.resumed") {
          // Only a resume ends a cancellation, whatever the snapshot's dates say.
          await repository.update(s.id, { ...this.subscriptionFields(s, true), endsAt: null });
          break;
        }
        const cancels =
          event.eventName.startsWith("subscription.canceled") ||
          event.eventName === "subscription.cancellation_grace_period_completed";
        await repository.update(s.id, this.subscriptionFields(s, cancels));
        break;
      }
      case "order.paid":
      case "order.payment_failed": {
        if (!this.wiring.orders) break;
        // Deliveries frozen before orders carried discounts omit them; store them as empty.
        const order = event.object;
        const result = await this.persist<Order>(this.wiring.orders, {
          ...order,
          discounts: order.discounts ?? [],
          lines: order.lines.map((line) => ({ ...line, discounts: line.discounts ?? [] })),
        });
        if (result.created && result.record && event.eventName === "order.paid")
          await this.wiring.events?.dispatch({
            known: true,
            eventName: "local.order_created",
            object: result.record,
          });
        break;
      }
      case "order.canceled": {
        const repository = this.wiring.orders;
        if (repository && (await repository.findByVatlyId(event.object.id)))
          await repository.update(event.object.id, {
            status: event.object.status,
            cancellationReason: event.object.cancellationReason,
          });
        break;
      }
      case "refund.completed":
      case "refund.failed":
      case "refund.canceled":
        // Deliveries frozen before refunds carried metadata omit it; store it as null.
        if (this.wiring.refunds)
          await this.persist<Refund>(this.wiring.refunds, {
            ...event.object,
            metadata: event.object.metadata ?? null,
          });
        break;
      case "order.chargeback_received":
      case "order.chargeback_reversed":
        await this.storeChargeback(event.object);
        break;
      // Scheduled changes, catalog, checkout and setup events are dispatch-only.
    }
  }
  /**
   * The whole signed snapshot, with `endsAt` derived from it. A null mandate on a
   * billing event leaves the stored mandate unchanged; `sync()` reconciles removal.
   *
   * Deliveries can arrive late or be retried after newer ones, so only events that
   * change the cancellation (`authoritative`: cancellations, grace completion and
   * resume) write the end date, cancellation time and reason, as fluent-php's
   * update reactions never touch them. An old snapshot can then neither give an
   * ended subscription its access back nor cancel a resumed one.
   */
  private subscriptionFields(s: Subscription, authoritative: boolean): Partial<LocalSubscription> {
    const { mandate, ...snapshot } = s;
    const fields: Partial<LocalSubscription> = {
      ...snapshot,
      ...(mandate ? { mandate } : {}),
      endsAt: subscriptionEndsAt(s),
    };
    if (!authoritative)
      for (const key of ["endsAt", "endedAt", "canceledAt", "cancellationReason"] as const)
        delete fields[key];
    return fields;
  }
}

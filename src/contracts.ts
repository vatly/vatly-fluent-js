import type {
  Chargeback,
  Customer,
  Order,
  Refund,
  Subscription,
  VatlyClient,
  VatlyWebhookEvent,
} from "@getvatly/sdk";

export type Awaitable<T> = T | Promise<T>;
export interface CustomerProfile {
  vatlyId?: string;
  email?: Customer["email"];
  name?: Customer["name"];
}

/** Implement bind atomically with unique constraints on BOTH sides; never silently reassign. */
export interface CustomerBindings {
  bind(vatlyId: string, hostId: string): Awaitable<void>;
  record(vatlyId: string): Awaitable<void>;
  vatlyCustomerIdFor(hostId: string): Awaitable<string | null>;
  hostCustomerIdFor(vatlyId: string): Awaitable<string | null>;
}

export type Stored<T> = T & { hostCustomerId: string | null };
export type LocalSubscription = Stored<Subscription> & { endsAt: string | null };
export interface Reader<T> {
  findByVatlyId(id: string): Awaitable<T | null>;
}
export interface Writer<T> {
  /** Return null if the host deliberately declines to persist. Unique resource id required. */
  store(data: T): Awaitable<T | null>;
  /** undefined means unchanged; null explicitly clears a nullable field. */
  update(id: string, data: Partial<T>): Awaitable<T>;
}
export interface Repository<T> extends Reader<T>, Writer<T> {}
export interface ReversalRepository<T> extends Repository<Stored<T>> {
  listForOrder(id: string): Awaitable<Stored<T>[]>;
  listForCustomer(id: string): Awaitable<Stored<T>[]>;
}
export type DomainEvent =
  | VatlyWebhookEvent
  | { known: true; eventName: "local.order_created"; object: Stored<Order> }
  | { known: true; eventName: "local.subscription_created"; object: LocalSubscription };
export interface EventDispatcher {
  dispatch(event: DomainEvent): Awaitable<void>;
}
export interface WebhookReaction {
  supports(event: VatlyWebhookEvent): boolean;
  handle(event: VatlyWebhookEvent): Awaitable<void>;
}
export interface WebhookCalls {
  /**
   * Retain `retained`, the verified envelope with personal data redacted
   * (including unsupported events), for audit/triage; never store `event` itself.
   * Run work and mark signed event.id processed atomically, in the same transaction
   * as the wired repositories. Return false for an already committed id. Roll back
   * on failure so delivery retries can finish. Use an outbox for external effects.
   */
  process(
    event: VatlyWebhookEvent,
    work: () => Promise<void>,
    retained: VatlyWebhookEvent,
  ): Promise<boolean>;
}
export interface Wiring {
  api: VatlyClient;
  redirectUrlSuccess?: string;
  redirectUrlCanceled?: string;
  webhookSecret?: string | readonly string[];
  bindings?: CustomerBindings;
  subscriptions?: Repository<LocalSubscription>;
  orders?: Repository<Stored<Order>>;
  refunds?: ReversalRepository<Refund>;
  chargebacks?: ReversalRepository<Chargeback>;
  webhookCalls?: WebhookCalls;
  events?: EventDispatcher;
  additionalWebhookReactions?: readonly WebhookReaction[];
}

/** Base class of every error Fluent throws itself; SDK errors pass through unchanged. */
export class FluentError extends Error {
  override name = "FluentError";
}
/** A feature was used whose dependency is missing from `Wiring`, such as `subscriptions`. */
export class IncompleteWiringError extends FluentError {
  override name = "IncompleteWiringError";
  constructor(readonly dependency: string) {
    super(`Missing wiring: ${dependency}`);
  }
}
/** Information a request needs is missing, such as redirect URLs, items or an email. */
export class IncompleteInformationError extends FluentError {
  override name = "IncompleteInformationError";
  constructor(
    message: string,
    readonly fields: readonly string[],
  ) {
    super(message);
  }
}
/** Input the API would refuse, caught before any request is sent. */
export class InvalidInputError extends FluentError {
  override name = "InvalidInputError";
}
/**
 * A customer binding would be overwritten. `existingVatlyCustomerId` is the Vatly
 * customer the host customer is already bound to; `existingHostCustomerId` is the
 * host customer the Vatly customer is already bound to. `attemptedVatlyCustomerId`
 * is null when Fluent was asked to create a new Vatly customer.
 */
export class CustomerAlreadyBoundError extends FluentError {
  override name = "CustomerAlreadyBoundError";
  constructor(
    readonly hostCustomerId: string,
    readonly attemptedVatlyCustomerId: string | null,
    readonly existingVatlyCustomerId: string | null,
    readonly existingHostCustomerId: string | null = null,
  ) {
    super(
      attemptedVatlyCustomerId === null
        ? `Host customer "${hostCustomerId}" is already bound to Vatly customer "${existingVatlyCustomerId}".`
        : `Cannot bind host customer "${hostCustomerId}" to Vatly customer "${attemptedVatlyCustomerId}": ${[
            existingVatlyCustomerId && `the host customer is bound to "${existingVatlyCustomerId}"`,
            existingHostCustomerId && `the Vatly customer is bound to "${existingHostCustomerId}"`,
          ]
            .filter(Boolean)
            .join(" and ")}.`,
    );
  }
}
export function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new IncompleteWiringError(name);
  return value;
}

/** Rejects metadata the API would answer with 422, before any request is sent. */
export function assertMetadata(metadata: unknown): void {
  if (metadata === undefined || metadata === null) return;
  if (typeof metadata !== "object" || Array.isArray(metadata))
    throw new InvalidInputError("Metadata must be an object of string values.");
  const entries = Object.entries(metadata);
  if (entries.length > 50) throw new InvalidInputError("Metadata allows at most 50 keys.");
  for (const [key, value] of entries) {
    if (key.length > 40)
      throw new InvalidInputError(`Metadata key "${key}" exceeds 40 characters.`);
    if (typeof value !== "string")
      throw new InvalidInputError(`Metadata value for "${key}" must be a string.`);
    if (value.length > 500)
      throw new InvalidInputError(`Metadata value for "${key}" exceeds 500 characters.`);
  }
}

/**
 * When a subscription's access ends: `endedAt` once it has ended (`canceledAt`
 * if a canceled subscription has none); while it is canceled but still paid for
 * (a grace period), the end of the paid period (`renewedUntil`, else
 * `nextRenewalAt`, like vatly-api-php); null while it is not canceled.
 * `canceledAt` is when the cancellation was requested, so it is only the last
 * resort when the API sends no period end.
 */
export function subscriptionEndsAt(
  subscription: Pick<
    Subscription,
    "status" | "endedAt" | "canceledAt" | "renewedUntil" | "nextRenewalAt"
  >,
): string | null {
  if (subscription.endedAt) return subscription.endedAt;
  // Ended without an end time: access ended when it was canceled, never at the period end.
  if (subscription.status === "canceled") return subscription.canceledAt;
  const canceled = subscription.canceledAt !== null || subscription.status === "on_grace_period";
  if (!canceled) return null;
  return subscription.renewedUntil ?? subscription.nextRenewalAt ?? subscription.canceledAt;
}

/** What {@link redactWebhookEvent} puts in place of each personal string. */
export const REDACTED = "[redacted]";
/** Top-level fields of Vatly's event objects that hold personal data. */
export const PERSONAL_FIELDS = [
  "customerDetails",
  "billingAddress",
  "shippingAddress",
  "mandate",
] as const;

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v)]));
  return typeof value === "string" ? REDACTED : value;
}

/**
 * A copy of the event for the webhook-call log, like fluent-php's
 * `WebhookCallRedactor`: every string inside the object's customer details,
 * addresses and mandate becomes `"[redacted]"`, and so do a customer object's
 * own `email` and `name` (as on `customer.newsletter_consent_given`), so the
 * customer's name, email, address, tax ID and payment details are not retained.
 * A top-level `name` on any other resource, such as a plan, is kept. Keys,
 * nesting and the rest of the event stay as they are. The input is not modified.
 */
export function redactWebhookEvent<E extends VatlyWebhookEvent>(event: E): E {
  const object = event.object;
  if (object === null || typeof object !== "object" || Array.isArray(object)) return event;
  const redacted: Record<string, unknown> = { ...object };
  const fields =
    redacted.resource === "customer" ? [...PERSONAL_FIELDS, "email", "name"] : PERSONAL_FIELDS;
  for (const field of fields) if (field in redacted) redacted[field] = redactValue(redacted[field]);
  return { ...event, object: redacted };
}

/** PHP's endsAt-based predicates; not a substitute for Vatly's status field. */
export function subscriptionState(endsAt: string | null, now = Date.now()) {
  const cancelled = endsAt !== null;
  const onGracePeriod = cancelled && Date.parse(endsAt) > now;
  return {
    cancelled,
    onGracePeriod,
    active: !cancelled || onGracePeriod,
    valid: !cancelled || onGracePeriod,
    recurring: !cancelled,
    ended: cancelled && !onGracePeriod,
  };
}

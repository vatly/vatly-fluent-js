import {
  type Order,
  type RequestOptions,
  type UpdateSubscriptionBillingRequest,
  type UpdateSubscriptionRequest,
  toMinorUnits,
} from "@getvatly/sdk";
import {
  IncompleteInformationError,
  type LocalSubscription,
  type Wiring,
  required,
  subscriptionEndsAt,
  subscriptionState,
} from "./contracts.js";

/**
 * A subscription to act on. Built from a stored record, `model()` returns it; built
 * from an id, `model()` returns null until a method here saves the subscription
 * locally. Every API call needs only the id.
 */
export class SubscriptionHandle<M extends LocalSubscription | null = LocalSubscription> {
  readonly id: string;
  private record: M;
  constructor(
    private readonly wiring: Wiring,
    recordOrId: M | string,
  ) {
    this.id = typeof recordOrId === "string" ? recordOrId : (recordOrId as LocalSubscription).id;
    this.record = (typeof recordOrId === "string" ? null : recordOrId) as M;
  }
  model(): M {
    return this.record;
  }
  /** Throws `IncompleteInformationError` on a handle built from an id that has no local record yet. */
  state(now = Date.now()) {
    if (!this.record)
      throw new IncompleteInformationError(
        "This subscription has no local record yet; build the handle from the stored record or call sync() first.",
        ["endsAt"],
      );
    return subscriptionState(this.record.endsAt, now);
  }
  /**
   * Saves the API's answer to the stored subscription. A handle built from an id
   * whose subscription is not stored yet saves nothing; the webhook that follows
   * creates it, and `model()` stays null.
   */
  private async updateLocal(
    data: Partial<LocalSubscription>,
  ): Promise<SubscriptionHandle<LocalSubscription>> {
    const repository = required(this.wiring.subscriptions, "subscriptions");
    if (this.record || (await repository.findByVatlyId(this.id)))
      this.record = (await repository.update(this.id, data)) as M;
    return this as SubscriptionHandle<LocalSubscription>;
  }
  async swap(
    planId: string,
    body: Omit<UpdateSubscriptionRequest, "subscriptionPlanId"> = {},
    opts?: RequestOptions,
  ) {
    const response = await this.wiring.api.subscriptions.update(
      this.id,
      { ...body, subscriptionPlanId: planId },
      opts,
    );
    return this.updateLocal({
      subscriptionPlanId: response.subscriptionPlanId,
      quantity: response.quantity,
    });
  }
  swapAndInvoice(
    planId: string,
    body: Omit<UpdateSubscriptionRequest, "subscriptionPlanId"> = {},
    opts?: RequestOptions,
  ) {
    return this.swap(planId, { ...body, applyImmediately: true, invoiceImmediately: true }, opts);
  }
  swapWithoutCharge(
    planId: string,
    body: Omit<UpdateSubscriptionRequest, "subscriptionPlanId"> = {},
    opts?: RequestOptions,
  ) {
    return this.swap(planId, { ...body, applyImmediately: true, prorationCharge: false }, opts);
  }
  async resume(opts?: RequestOptions) {
    const response = await this.wiring.api.subscriptions.resume(this.id, opts);
    return this.updateLocal({ ...response, endsAt: null });
  }
  cancel(opts?: RequestOptions & { immediately?: boolean }) {
    return this.wiring.api.subscriptions.cancel(this.id, opts);
  }
  async sync() {
    const response = await this.wiring.api.subscriptions.get(this.id);
    return this.updateLocal({ ...response, endsAt: subscriptionEndsAt(response) });
  }
  async scheduledUpdate() {
    return (await this.wiring.api.subscriptions.get(this.id)).scheduledUpdate;
  }
  async hasScheduledUpdate() {
    return (await this.scheduledUpdate()) !== null;
  }
  async cancellationReason() {
    return (await this.wiring.api.subscriptions.get(this.id)).cancellationReason;
  }
  async updateBilling(body: Partial<UpdateSubscriptionBillingRequest> = {}, opts?: RequestOptions) {
    const payload = {
      redirectUrlSuccess: this.wiring.redirectUrlSuccess ?? "",
      redirectUrlCanceled: this.wiring.redirectUrlCanceled ?? "",
      ...body,
    };
    const missing = (["redirectUrlSuccess", "redirectUrlCanceled"] as const).filter(
      (field) => !payload[field],
    );
    if (missing.length)
      throw new IncompleteInformationError(
        "Success and cancellation billing redirect URLs are required.",
        missing,
      );
    return (await this.wiring.api.subscriptions.createBillingUpdateLink(this.id, payload, opts))
      .href;
  }
}

export class OrderHandle {
  private cached?: Order;
  constructor(
    private readonly wiring: Wiring,
    readonly id: string,
  ) {}
  async model() {
    this.cached ??= await this.wiring.api.orders.get(this.id);
    return this.cached;
  }
  async sync(): Promise<this> {
    this.cached = await this.wiring.api.orders.get(this.id);
    return this;
  }
  async invoiceUrl() {
    return (await this.model()).links.customerInvoice?.href ?? null;
  }
  async reversedSubtotal() {
    return toMinorUnits((await this.model()).reversedSubtotal);
  }
  async refundableSubtotal() {
    return toMinorUnits((await this.model()).refundableSubtotal);
  }
  async isReversed() {
    return (await this.reversedSubtotal()) > 0n;
  }
  async isFullyReversed() {
    const order = await this.model();
    return (
      toMinorUnits(order.reversedSubtotal) > 0n && toMinorUnits(order.refundableSubtotal) === 0n
    );
  }
  async isPartiallyReversed() {
    return (await this.isReversed()) && !(await this.isFullyReversed());
  }
  refunds() {
    return this.wiring.refunds?.listForOrder(this.id) ?? [];
  }
  chargebacks() {
    return this.wiring.chargebacks?.listForOrder(this.id) ?? [];
  }
  async lines() {
    return (await this.model()).lines;
  }
  /** Every discount on the order, once each; each line's share is on `line.discounts`. */
  async discounts() {
    return (await this.model()).discounts;
  }
  async hasDiscount() {
    return (await this.discounts()).length > 0;
  }
  /** What the order's discounts take off, excluding taxes, in minor units of the order's currency. */
  async discountAmount() {
    return (await this.discounts()).reduce((sum, d) => sum + toMinorUnits(d.amount), 0n);
  }
}

import type {
  BillingAddress,
  CheckoutDiscount,
  CheckoutProduct,
  CreateCheckoutRequest,
  EurMoney,
  Metadata,
  RequestOptions,
} from "@getvatly/sdk";
import {
  type CustomerProfile,
  IncompleteInformationError,
  InvalidInputError,
  type Wiring,
  assertMetadata,
} from "./contracts.js";

export class CheckoutBuilder {
  protected data: CreateCheckoutRequest;
  constructor(
    protected readonly wiring: Wiring,
    profile: CustomerProfile = {},
  ) {
    this.data = {
      products: [],
      customerId: profile.vatlyId,
      redirectUrlSuccess: wiring.redirectUrlSuccess ?? "",
      redirectUrlCanceled: wiring.redirectUrlCanceled ?? "",
    };
  }
  withRedirectUrlSuccess(url: string): this {
    this.data.redirectUrlSuccess = url;
    return this;
  }
  withRedirectUrlCanceled(url: string): this {
    this.data.redirectUrlCanceled = url;
    return this;
  }
  withMetadata(metadata: Metadata): this {
    this.data.metadata = metadata;
    return this;
  }
  withLocale(locale: string | null): this {
    this.data.locale = locale;
    return this;
  }
  withBillingAddress(address: BillingAddress): this {
    this.data.billingAddress = address;
    return this;
  }
  /**
   * Take a percentage off each product's first payment; renewals are charged
   * the full price. For a subscription on trial, that is its first payment after
   * the trial. Above 0 and below 100, at most three decimals. Each call adds a
   * discount; Vatly takes one per checkout for now and answers a second with 422.
   */
  withPercentageDiscount(percentage: number | string, description?: string): this {
    return this.addDiscount({ percentage }, description);
  }
  /**
   * Take a fixed EUR amount, such as `"10.00"`, off the products' first payments.
   * It is on the products' tax basis: excluding taxes on tax-exclusive prices,
   * including them on tax-inclusive ones. Each call adds a discount; Vatly takes
   * one per checkout for now and answers a second with 422.
   */
  withAmountDiscount(amount: EurMoney | string, description?: string): this {
    const money: EurMoney =
      typeof amount === "string" ? { value: amount, currency: "EUR" } : { ...amount };
    return this.addDiscount({ amount: money }, description);
  }
  private addDiscount(discount: CheckoutDiscount, description?: string): this {
    const entry: CheckoutDiscount =
      description === undefined ? discount : { description, ...discount };
    this.data.discounts = [...(this.data.discounts ?? []), entry];
    return this;
  }
  withItems(items: readonly CheckoutProduct[]): this {
    this.data.products.push(...structuredClone(items));
    return this;
  }
  /** Mode is controlled by the SDK key, never a spoofable payload flag. */
  withTestmode(testmode: boolean): this {
    if (testmode !== (this.wiring.api.mode === "test"))
      throw new InvalidInputError("Requested checkout mode does not match the API key.");
    return this;
  }
  inTestmode(): this {
    return this.withTestmode(true);
  }
  inLiveMode(): this {
    return this.withTestmode(false);
  }
  payload(overrides: Partial<CreateCheckoutRequest> = {}): CreateCheckoutRequest {
    return structuredClone({ ...this.data, ...overrides });
  }
  create(overrides: Partial<CreateCheckoutRequest> = {}, opts?: RequestOptions) {
    const body = this.payload(overrides);
    if (!body.products.length || body.products.some((p) => !p.id))
      throw new IncompleteInformationError(
        "At least one product or subscription plan is required.",
        ["products"],
      );
    if (!body.redirectUrlSuccess || !body.redirectUrlCanceled)
      throw new IncompleteInformationError("Success and cancellation redirect URLs are required.", [
        "redirectUrlSuccess",
        "redirectUrlCanceled",
      ]);
    assertMetadata(body.metadata);
    return this.wiring.api.checkouts.create(body, opts).then((checkout) =>
      Object.assign(checkout, {
        getUrl: () => checkout.links.checkoutUrl.href,
      }),
    );
  }
}

export class SubscriptionBuilder extends CheckoutBuilder {
  private item: CheckoutProduct = { id: "", quantity: 1 };
  toPlan(id: string): this {
    this.item.id = id;
    return this;
  }
  withQuantity(quantity: number): this {
    if (!Number.isSafeInteger(quantity) || quantity < 1)
      throw new InvalidInputError("Quantity must be a positive integer.");
    this.item.quantity = quantity;
    return this;
  }
  withTrialDays(days: number): this {
    if (!Number.isSafeInteger(days) || days < 1)
      throw new InvalidInputError("Trial days must be a positive integer.");
    this.item.trialDays = days;
    return this;
  }
  withTrialEndsAt(date: Date, now = Date.now()): this {
    const days = Math.ceil((date.getTime() - now) / 86_400_000);
    return this.withTrialDays(days);
  }
  override payload(overrides: Partial<CreateCheckoutRequest> = {}): CreateCheckoutRequest {
    return super.payload({ products: [this.item], ...overrides });
  }
}

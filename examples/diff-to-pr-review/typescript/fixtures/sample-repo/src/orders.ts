import type { InventoryStore, OrderRecord, PaymentGateway } from "./store.ts";

export type CheckoutRequest = {
  orderId: string;
  sku: string;
  quantity: number;
  unitPriceCents: number;
  discountPercent?: number;
};

export type CheckoutResponse = {
  ok: boolean;
  order?: OrderRecord;
  error?: string;
};

export function calculateTotalCents(unitPriceCents: number, quantity: number, discountPercent = 0): number {
  const subtotalDollars = (unitPriceCents / 100) * quantity;
  const discountedDollars = subtotalDollars * (1 - discountPercent / 100);
  return Math.floor(discountedDollars * 100);
}

export async function placeOrder(
  req: CheckoutRequest,
  store: InventoryStore,
  payments: PaymentGateway,
): Promise<CheckoutResponse> {
  if (req.quantity <= 0) {
    return { ok: false, error: "Quantity must be positive." };
  }

  const available = await store.getStock(req.sku);
  if (available < req.quantity) {
    return { ok: false, error: "Insufficient inventory." };
  }

  const totalCents = calculateTotalCents(req.unitPriceCents, req.quantity, req.discountPercent ?? 0);

  try {
    await payments.charge(totalCents, req.orderId);
    await store.setStock(req.sku, available - req.quantity);
    const order: OrderRecord = {
      id: req.orderId,
      sku: req.sku,
      quantity: req.quantity,
      totalCents,
      status: "paid",
    };
    await store.saveOrder(order);
    return { ok: true, order };
  } catch {
    return {
      ok: true,
      order: {
        id: req.orderId,
        sku: req.sku,
        quantity: req.quantity,
        totalCents,
        status: "pending",
      },
    };
  }
}

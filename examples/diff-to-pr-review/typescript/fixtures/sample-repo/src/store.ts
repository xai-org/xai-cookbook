export type OrderRecord = {
  id: string;
  sku: string;
  quantity: number;
  totalCents: number;
  status: "paid" | "pending";
};

export type PaymentResult = {
  transactionId: string;
};

export interface InventoryStore {
  getStock(sku: string): Promise<number>;
  setStock(sku: string, nextStock: number): Promise<void>;
  saveOrder(order: OrderRecord): Promise<void>;
}

export interface PaymentGateway {
  charge(amountCents: number, idempotencyKey: string): Promise<PaymentResult>;
}

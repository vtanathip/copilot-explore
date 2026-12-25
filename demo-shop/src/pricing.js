// Pricing rules for Tiny Shop. Product rules live in docs/pricing-and-checkout.md.
// All money is integer cents.

export const PRODUCTS = [
  { id: "mug", name: "Ceramic Mug", priceCents: 1250 },
  { id: "lamp", name: "Desk Lamp", priceCents: 2500 },
  { id: "notebook", name: "Notebook", priceCents: 725 },
  { id: "mouse", name: "Wireless Mouse", priceCents: 1999 },
];

const COUPONS = {
  WELCOME10: { rate: 0.1 },
};

const FREE_SHIPPING_MIN_CENTS = 5000;
const SHIPPING_CENTS = 499;

export function newCart() {
  return { items: {}, coupons: [], note: "" };
}

/** Returns an error message, or null when the coupon was applied. */
export function applyCoupon(cart, code) {
  const key = String(code ?? "").trim();
  if (!COUPONS[key]) return "That coupon code is not valid.";
  cart.coupons.push(key);
  return null;
}

export function priceCart(cart) {
  const items = Object.entries(cart.items).map(([id, qty]) => {
    const product = PRODUCTS.find((p) => p.id === id);
    return { id, name: product.name, priceCents: product.priceCents, qty, lineCents: product.priceCents * qty };
  });
  const units = items.reduce((sum, item) => sum + item.qty, 0);
  const subtotalCents = items.reduce((sum, item) => sum + item.lineCents, 0);
  const discountCents = cart.coupons.reduce(
    (sum, code) => sum + Math.floor(subtotalCents * COUPONS[code].rate),
    0,
  );
  const afterDiscountCents = subtotalCents - discountCents;
  const shippingCents =
    items.length === 0 || afterDiscountCents > FREE_SHIPPING_MIN_CENTS ? 0 : SHIPPING_CENTS;
  return {
    items,
    units,
    coupons: cart.coupons,
    note: cart.note,
    subtotalCents,
    discountCents,
    shippingCents,
    totalCents: afterDiscountCents + shippingCents,
  };
}

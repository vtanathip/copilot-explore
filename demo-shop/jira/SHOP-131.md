# SHOP-131: Cart total not updated after removing an item

- **Type:** Bug
- **Status:** Done
- **Component:** Cart, pricing

## Description

Removing a product from the cart left the old total on screen until the page was reloaded. A buyer could reach checkout with a total that still included the removed product.

## Resolution

The cart is now re-priced on the server after every change, and the page redraws from the server's answer.

## Comments

**QA, on closing:** Verified. This is the third pricing defect this quarter (see SHOP-118 on rounding and SHOP-124 on shipping). The pricing code deserves extra attention whenever totals, discounts or shipping are touched.

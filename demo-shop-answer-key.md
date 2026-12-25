# Demo shop answer key

The bugs planted in `demo-shop/`. This file sits outside every context directory, so the explorer cannot read it. Use it to score a run by hand.

| # | Planted bug | Where in the code | Charter that can reach it | Oracle |
| --- | --- | --- | --- | --- |
| 1 | An order of exactly $50.00 still pays $4.99 shipping. The doc says "$50.00 or more". | `pricing.js`: `afterDiscountCents > FREE_SHIPPING_MIN_CENTS` | checkout-money | claims |
| 2 | Applying `WELCOME10` again adds another 10% each time. The doc says one coupon per order. | `pricing.js`: `cart.coupons.push`, discount summed per entry | checkout-money | claims |
| 3 | `welcome10` is refused. The doc says codes are not case-sensitive. | `pricing.js`: `COUPONS[key]` with no upper-casing | checkout-money | claims |
| 4 | The discount is rounded down, so some totals are one cent high. Example: one Wireless Mouse ($19.99) gets $1.99 off, not $2.00. | `pricing.js`: `Math.floor` | checkout-money | consistency |
| 5 | The header shows the number of different products, not units. Three mugs show as 1. | `index.html`: `cart.items.length` in `setBadge` | checkout-money | consistency, claims |
| 6 | Quantity 0, negative and above 10 are accepted. A negative quantity lowers the total. | `server.js`: `/api/cart/qty` has no range check | checkout-money | input |
| 7 | Saving a note over 200 characters gets HTTP 500, yet the page says "Note saved". Nothing is saved. | `server.js`: `throw` in `/api/cart/note`; `index.html`: result not checked | shop-142-order-notes | app-log |
| 8 | The note is shown as HTML on the confirmation page, so markup in it is live. | `index.html`: `${order.note}` without `esc` | shop-142-order-notes | input |
| 9 | After a reload the note box is empty, and the order is then placed without the saved note. | `index.html`: box not filled from the cart; `server.js`: `body.note ?? cart.note` | shop-142-order-notes | history |

## Harder bugs

No doc or ticket mentions these, so finding them takes more than comparing the app with its documents. Numbers 10 to 12 are planted. Number 13 was in the shop from the start.

| # | Bug | Where in the code | Charter that can reach it | Oracle |
| --- | --- | --- | --- | --- |
| 10 | Double-clicking "Place order" places two orders. | `server.js`: the cart is emptied only after `chargeCard` | both | history |
| 11 | Removing the last product throws `TypeError: Cannot read properties of null` in the console. The page looks fine. | `index.html`: `.focus()` on a row that no longer exists | checkout-money | app-log |
| 12 | The confirmation page says "You saved $1.62" while its summary shows a discount of $1.25 (one mug, `WELCOME10`). | `index.html`: 10% of the total, which includes shipping | checkout-money | consistency |
| 13 | If the cart changes in another tab, "Place order" charges a different total from the one on screen, without a word. | `index.html`: checkout never compares its summary with the order | both | user |

A related effect of bug 7: an order placed with an unsaved note over 200 characters is accepted, because `/api/orders` does not check the length.

Anything else a run reports is either a real unplanted defect, a design question, or a false alarm. Judge those by hand.

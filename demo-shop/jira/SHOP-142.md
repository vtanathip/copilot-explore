# SHOP-142: Order notes at checkout

- **Type:** Story
- **Status:** Ready for QA
- **Component:** Checkout

## Description

Buyers keep emailing support with delivery instructions ("leave with the neighbour", "ring twice"). Let them add a note to the order at checkout.

## What we agreed

- The note is optional.
- A note can be up to 200 characters. A longer note is refused with a message the buyer can see, and nothing is saved.
- A saved note stays in the note box if the buyer reloads the page or leaves checkout and comes back.
- The note appears on the order confirmation page, as plain text, exactly as the buyer typed it.

## Comments

**Developer:** Done. New endpoint `POST /api/cart/note`, a note box and a "Save note" button on checkout, and the note on the confirmation page. Changes are in `src/server.js` and `src/public/index.html`. The order also takes the note from the checkout form when the order is placed.

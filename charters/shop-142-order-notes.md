# What did SHOP-142 change?

**Mission.** SHOP-142 added order notes to checkout and is waiting for QA. Explore what the change touches and what it may have broken.

**Persona.** A buyer who types unusual things and reloads at bad moments.

**Lean on**

- Edge input in the note: nothing, one character, right at the length limit and past it, emoji, line breaks, markup.
- State: reload, back and forward, saving twice, leaving checkout and coming back, before and after the order is placed.
- The app log after every save and every order.
- Each claim the ticket makes about how notes behave.

**Read first.** `SHOP-142.md`, then the code that saves and shows notes, if it is in the context folders.

**Limits.** Stay in checkout and order confirmation. Use the cart only to get something to check out. Prices and coupons are out of scope; another charter covers them.

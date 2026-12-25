// Tiny Shop: a small demo web shop. No dependencies. State is in memory, one cart per browser session.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PRODUCTS, applyCoupon, newCart, priceCart } from "./pricing.js";

const PORT = Number(process.env.PORT ?? 4173);
const NOTE_MAX = 200;
const BODY_MAX_BYTES = 100_000;
const INDEX = new URL("./public/index.html", import.meta.url);

/** sid -> { cart, orders: Map<orderId, order> } */
const sessions = new Map();
let nextOrderNumber = 1001;

/** Stand-in for the payment provider, which takes a moment to answer. */
const chargeCard = () => new Promise((resolve) => setTimeout(resolve, 300));

function sessionFor(req, res) {
  const sid = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
  if (sid && sessions.has(sid)) return sessions.get(sid);
  const fresh = { cart: newCart(), orders: new Map() };
  const id = randomUUID();
  sessions.set(id, fresh);
  res.setHeader("Set-Cookie", `sid=${id}; Path=/; HttpOnly; SameSite=Lax`);
  return fresh;
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_MAX_BYTES) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("invalid JSON"), { status: 400 });
  }
}

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function handleApi(req, res, pathname) {
  const session = sessionFor(req, res);
  const { cart } = session;
  const route = `${req.method} ${pathname}`;

  if (route === "GET /api/products") return send(res, 200, PRODUCTS);
  if (route === "GET /api/cart") return send(res, 200, priceCart(cart));

  if (route === "POST /api/cart/add") {
    const { id } = await readJson(req);
    if (!PRODUCTS.some((p) => p.id === id)) return send(res, 404, { error: "Unknown product." });
    cart.items[id] = (cart.items[id] ?? 0) + 1;
    return send(res, 200, priceCart(cart));
  }

  if (route === "POST /api/cart/qty") {
    const { id, qty } = await readJson(req);
    if (!(id in cart.items)) return send(res, 404, { error: "That product is not in the cart." });
    const quantity = Number(qty);
    if (!Number.isInteger(quantity)) return send(res, 400, { error: "Quantity must be a whole number." });
    cart.items[id] = quantity;
    return send(res, 200, priceCart(cart));
  }

  if (route === "POST /api/cart/remove") {
    const { id } = await readJson(req);
    delete cart.items[id];
    return send(res, 200, priceCart(cart));
  }

  if (route === "POST /api/cart/coupon") {
    const { code } = await readJson(req);
    const error = applyCoupon(cart, code);
    if (error) return send(res, 400, { error });
    return send(res, 200, priceCart(cart));
  }

  if (route === "POST /api/cart/coupon/clear") {
    cart.coupons = [];
    return send(res, 200, priceCart(cart));
  }

  // SHOP-142: order notes
  if (route === "POST /api/cart/note") {
    const note = String((await readJson(req)).note ?? "");
    if (note.length > NOTE_MAX) throw new Error(`note exceeds ${NOTE_MAX} characters`);
    cart.note = note;
    return send(res, 200, priceCart(cart));
  }

  if (route === "POST /api/orders") {
    const body = await readJson(req);
    const name = String(body.name ?? "").trim();
    const address = String(body.address ?? "").trim();
    if (Object.keys(cart.items).length === 0) return send(res, 400, { error: "Your cart is empty." });
    if (!name || !address) return send(res, 400, { error: "Name and address are required." });
    const order = {
      id: String(nextOrderNumber++),
      name,
      address,
      ...priceCart(cart),
      note: body.note ?? cart.note,
    };
    await chargeCard(order);
    session.orders.set(order.id, order);
    session.cart = newCart();
    return send(res, 201, order);
  }

  const orderId = /^\/api\/orders\/(\d+)$/.exec(pathname)?.[1];
  if (req.method === "GET" && orderId) {
    const order = session.orders.get(orderId);
    return order ? send(res, 200, order) : send(res, 404, { error: "Order not found." });
  }

  return send(res, 404, { error: "Not found." });
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  try {
    if (pathname.startsWith("/api/")) return await handleApi(req, res, pathname);
    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(await readFile(INDEX));
    }
    send(res, 404, { error: "Not found." });
  } catch (err) {
    if (err.status) return send(res, err.status, { error: err.message });
    console.error(err);
    send(res, 500, { error: "Something went wrong." });
  }
});

server.listen(PORT, "127.0.0.1", () => console.log(`Tiny Shop on http://localhost:${PORT}`));

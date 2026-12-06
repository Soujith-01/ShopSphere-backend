# Eazy — Multi-Vendor E-Commerce Marketplace

**Eazy** (repository name: `ShopSphere`) is a full-stack, multi-vendor e-commerce marketplace where independent sellers open their own stores, list products, and fulfil orders, while customers browse, cart, checkout, pay, track deliveries and raise support tickets — all in one platform.

🌐 **Live website:** [https://easyshopify.vercel.app/](https://easyshopify.vercel.app/)

---

## Table of Contents

- [Overview](#overview)
- [Features](#features)
- [Tech Stack](#tech-stack)
- [Repository Structure](#repository-structure)
- [Getting Started](#getting-started)
- [Environment Variables](#environment-variables)
- [API Overview](#api-overview)
- [Testing](#testing)
- [Deployment](#deployment)
- [License](#license)

---

## Overview

The platform has five roles, each with a dedicated dashboard:

| Role | What they do |
|------|--------------|
| **Customer** | Browse categories, search products, cart, wishlist, checkout, pay, review, track orders, chat with support |
| **Seller** | Register a store (admin-approved), manage products/variants/inventory, sync a Google Sheet, process orders, handle returns, view revenue analytics |
| **Admin** | Approve sellers, moderate products, manage categories & coupons, monitor orders and platform analytics, deactivate accounts |
| **Delivery** | Browse available orders near them, accept a delivery, update GPS location, mark delivered |
| **Support** | Pick up customer tickets, reply in real time, set priority and status |

A single checkout is split into **sub-orders per seller**, so each vendor ships only their own items.

---

## Features

- **Multi-vendor checkout** — one parent order split into per-seller sub-orders
- **Order state machine** — `placed → confirmed → packed → shipped → out_for_delivery → delivered`, with a full audit trail
- **Returns & refunds** — `pending → approved → return_shipped → return_received → refunded`, with automatic stock restoration
- **Seller onboarding** — seller applications are reviewed and approved/rejected by admins before login is allowed
- **Product variants & stock** — SKU-level variants, low-stock thresholds, quick restock
- **Coupons** — platform / seller / category / product scoped, with usage limits
- **Payments** — Razorpay integration plus a mock gateway page for local development; seller wallets and withdrawals
- **Product images** — browser-side compression, Cloudinary storage, MongoDB references
- **Google Sheets sync** — every store owns a spreadsheet with `Products` (two-way), `Orders` and `Inventory` tabs
- **AI assistance (Gemini)** — product descriptions, an Ask-AI description assistant, semantic search with keyword fallback, and behaviour-based recommendations
- **Real-time** — Socket.io notifications and live customer ↔ support chat
- **Auth** — JWT access/refresh tokens in cookies, Google OAuth 2.0, bcrypt password hashing, role-based authorization
- **Hardening** — Helmet headers, rate limiting, `express-validator` input validation, audit logs (auto-purged after 90 days)
- **Bilingual UI** — lightweight built-in localisation

---

## Tech Stack

**Frontend**
- React 19 + Vite
- Custom History-API router (no router dependency)
- Socket.io client, Lucide icons, Oxlint

**Backend**
- Node.js + Express 5 (ESM)
- MongoDB with Mongoose
- Socket.io
- JWT + bcryptjs + Passport (Google OAuth 2.0)
- Cloudinary (images), Nodemailer (email), Razorpay (payments)
- Google APIs (Sheets, OAuth), `@google/genai` (Gemini)

---

## Repository Structure

```
ShopSphere/
├── Frontend/                 # React + Vite single-page app
│   ├── src/
│   │   ├── components/       # customer, seller, admin, delivery, support, auth, chat
│   │   ├── api.js            # API client
│   │   ├── router.js         # minimal client-side router
│   │   ├── i18n.jsx          # localisation
│   │   └── socket.js         # real-time client
│   └── vite.config.js
├── Backend/                  # Express 5 API + Socket.io
│   ├── server.js             # entry point, middleware, route mounting
│   ├── APIS/                 # route modules per role
│   ├── models/               # Mongoose models
│   ├── services/             # AI, payments, email, sheets, delivery assignment
│   ├── sockets/              # messaging and ticket chat handlers
│   ├── middlewares/          # auth, roles, validation, errors
│   ├── docs/                 # in-depth feature documentation
│   ├── test/                 # unit tests (node:test)
│   └── test-api.mjs          # end-to-end API runner
└── README.md
```

See [`Backend/README.md`](Backend/README.md) for the complete endpoint reference and [`Backend/docs/`](Backend/docs) for AI, Sheets sync and image-upload guides.

---

## Getting Started

**Prerequisites:** Node.js 20+, MongoDB (local or Atlas), and optionally Cloudinary / Google / Gemini / Razorpay credentials.

### 1. Backend

```bash
cd Backend
npm install
# create Backend/.env and fill in the values (see below)
npm run dev               # nodemon on http://localhost:3000
```

### 2. Frontend

```bash
cd Frontend
npm install
npm run dev               # Vite on http://localhost:5173
```

Point the frontend at the API with `VITE_API_BASE_URL` (defaults to `http://localhost:3000/api` in development, and to the deployed Render backend for production builds).

### 3. Build

```bash
cd Frontend
npm run build             # production bundle in Frontend/dist
```

---

## Environment Variables

Backend (`Backend/.env`):

```env
PORT=3000
NODE_ENV=development
CLIENT_URL=http://localhost:5173
MONGODB_URI=mongodb://localhost:27017/shopsphere

JWT_SECRET=your-secret
JWT_ACCESS_SECRET=              # optional, overrides JWT_SECRET for access tokens
JWT_REFRESH_SECRET=             # optional, overrides JWT_SECRET for refresh tokens

GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=

CLOUDINARY_CLOUD_NAME=
CLOUDINARY_API_KEY=
CLOUDINARY_API_SECRET=

RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=

GEMINI_API_KEY=                 # optional — search/recommendations degrade gracefully

GOOGLE_SPREADSHEET_ID=          # fallback sheet for stores created before personal sheets
SHEET_SYNC_ENABLED=true
SHEET_SYNC_INTERVAL_MS=300000
```

> Never commit real secrets. `Backend/.env` and `Frontend/.env*` are git-ignored; use your own values.

---

## API Overview

All endpoints live under `/api`:

| Prefix | Role | Endpoints |
|--------|------|-----------|
| `/api/auth` | public | register, login, logout, refresh, Google OAuth, password reset |
| `/api/customer` | customer (mostly) | products, categories, cart, wishlist, orders, reviews, coupons, profile, notifications, tickets |
| `/api/seller` | seller | products, variants, stock, store, Google Sheets, orders, returns, dashboard |
| `/api/admin` | admin | users, sellers, products moderation, categories, coupons, orders, analytics |
| `/api/delivery` | delivery | profile, location, available/active orders, delivery history |
| `/api/support` | support / admin | ticket queue, assignment, replies, status, priority |
| `/api/ai` | mixed | product descriptions, description chat, semantic search, events, recommendations |

The full annotated list is in [`Backend/README.md`](Backend/README.md).

---

## Testing

```bash
cd Backend
npm test                  # unit tests with a mocked Gemini client (no API key needed)
```

End-to-end API suite (drops its own test database on exit):

```bash
# terminal 1
PORT=3001 MONGODB_URI=mongodb://localhost:27017/shopsphere_apitest node server.js

# terminal 2
cd Backend && node test-api.mjs
```

There is also `Backend/common-req.http` for hand-testing every route from VS Code with the REST Client extension.

---

## Deployment

- **Frontend** — static Vite build deployed on Vercel: [https://easyshopify.vercel.app/](https://easyshopify.vercel.app/)
- **Backend** — Node/Express server (deployed on Render) with MongoDB Atlas; set `CLIENT_URL` to the deployed frontend origin and the provider's callback URLs for Google OAuth. Production frontend builds read `VITE_API_BASE_URL` from `Frontend/.env.production`.

---

## Topics

`ecommerce` · `marketplace` · `multi-vendor` · `react` · `vite` · `nodejs` · `express` · `mongodb` · `mongoose` · `socket-io` · `jwt` · `razorpay` · `cloudinary` · `gemini-ai` · `google-sheets` · `full-stack`

---

## License

ISC

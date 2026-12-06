<div align="center">

<img src="Frontend/src/assets/eazy-logo.png" alt="Eazy" width="104" />

# Eazy

**A multi-vendor e-commerce marketplace** — independent sellers run their own stores, customers shop across all of them, and every order is split per seller from a single checkout.

[![Live Demo](https://img.shields.io/badge/Live%20Demo-easyshopify.vercel.app-0F172A?style=flat-square&logo=vercel&logoColor=white)](https://easyshopify.vercel.app/)
![React](https://img.shields.io/badge/React-19-0F172A?style=flat-square&logo=react&logoColor=61DAFB)
![Vite](https://img.shields.io/badge/Vite-8-0F172A?style=flat-square&logo=vite&logoColor=FFD62E)
![Node.js](https://img.shields.io/badge/Node.js-20%2B-0F172A?style=flat-square&logo=nodedotjs&logoColor=5FA04E)
![Express](https://img.shields.io/badge/Express-5-0F172A?style=flat-square&logo=express&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-Mongoose-0F172A?style=flat-square&logo=mongodb&logoColor=47A248)
![License](https://img.shields.io/badge/License-ISC-0F172A?style=flat-square)

[Live Site](https://easyshopify.vercel.app/) · [Features](#features) · [Tech Stack](#tech-stack) · [Getting Started](#getting-started) · [API Reference](Backend/README.md)

</div>

---

## Overview

Eazy is a full-stack marketplace built around five roles. Each one gets its own dashboard, its own API surface, and its own permission boundary.

| Role | What they do |
|:-----|:-------------|
| **Customer** | Browse categories, search products, cart, wishlist, checkout, pay, review, track orders, chat with support |
| **Seller** | Register a store (admin-approved), manage products, variants and inventory, sync a Google Sheet, process orders, handle returns, view revenue analytics |
| **Admin** | Approve sellers, moderate products, manage categories and coupons, monitor orders and platform analytics, deactivate accounts |
| **Delivery** | Browse available orders nearby, accept a delivery, update GPS location, mark delivered |
| **Support** | Pick up customer tickets, reply in real time, set priority and status |

A single checkout becomes **one parent order and one sub-order per seller**, so each vendor ships only their own items — with their own status, tracking and returns.

---

## Features

**Commerce**

- **Multi-vendor checkout** — one parent order split into per-seller sub-orders
- **Order state machine** — `placed → confirmed → packed → shipped → out_for_delivery → delivered`, with a full audit trail
- **Returns and refunds** — `pending → approved → return_shipped → return_received → refunded`, with automatic stock restoration
- **Product variants and stock** — SKU-level variants, low-stock thresholds, quick restock
- **Coupons** — platform, seller, category or product scoped, with usage limits
- **Payments** — Razorpay integration plus a mock gateway for local development, seller wallets and withdrawals
- **Product images** — browser-side compression, Cloudinary storage, MongoDB references

**Seller tooling**

- **Seller onboarding** — applications are reviewed and approved or rejected by admins before login is allowed
- **Google Sheets sync** — every store owns a spreadsheet with `Products` (two-way), `Orders` and `Inventory` tabs
- **AI assistance (Gemini)** — product descriptions, an Ask-AI description assistant, semantic search with keyword fallback, and behaviour-based recommendations

**Platform**

- **Real-time** — Socket.io notifications and live customer-support chat
- **Auth** — JWT access and refresh tokens in cookies, Google OAuth 2.0, bcrypt hashing, role-based authorization
- **Hardening** — Helmet headers, rate limiting, `express-validator` input validation, audit logs purged after 90 days
- **Bilingual UI** — lightweight built-in localisation

---

## Tech Stack

| Layer | Stack |
|:------|:------|
| **Frontend** | React 19, Vite, custom History-API router (no router dependency), Socket.io client, Lucide icons, Oxlint |
| **Backend** | Node.js, Express 5 (ESM), MongoDB with Mongoose, Socket.io |
| **Auth** | JWT + bcryptjs + Passport (Google OAuth 2.0) |
| **Integrations** | Cloudinary (images), Nodemailer (email), Razorpay (payments), Google APIs (Sheets, OAuth), `@google/genai` (Gemini) |

---

## Repository Structure

```text
ShopSphere/
├── Frontend/                 React + Vite single-page app
│   ├── src/
│   │   ├── components/       customer, seller, admin, delivery, support, auth, chat
│   │   ├── api.js            API client
│   │   ├── router.js         minimal client-side router
│   │   ├── i18n.jsx          localisation
│   │   └── socket.js         real-time client
│   └── vite.config.js
├── Backend/                  Express 5 API + Socket.io
│   ├── server.js             entry point, middleware, route mounting
│   ├── APIS/                 route modules per role
│   ├── models/               Mongoose models
│   ├── services/             AI, payments, email, sheets, delivery assignment
│   ├── sockets/              messaging and ticket chat handlers
│   ├── middlewares/          auth, roles, validation, errors
│   ├── docs/                 in-depth feature documentation
│   ├── test/                 unit tests (node:test)
│   └── test-api.mjs          end-to-end API runner
└── README.md
```

See [`Backend/README.md`](Backend/README.md) for the complete endpoint reference and [`Backend/docs/`](Backend/docs) for the AI, Sheets sync and image-upload guides.

---

## Getting Started

**Prerequisites:** Node.js 20+, MongoDB (local or Atlas), and optionally Cloudinary, Google, Gemini and Razorpay credentials.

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

The frontend talks to the API through `VITE_API_BASE_URL` — it defaults to `http://localhost:3000/api` in development and to the deployed Render backend for production builds.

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

GEMINI_API_KEY=                 # optional — search and recommendations degrade gracefully

GOOGLE_SPREADSHEET_ID=          # fallback sheet for stores created before personal sheets
SHEET_SYNC_ENABLED=true
SHEET_SYNC_INTERVAL_MS=300000
```

> Never commit real secrets. `Backend/.env` and `Frontend/.env*` are git-ignored — use your own values.

---

## API Overview

All endpoints live under `/api`:

| Prefix | Role | Endpoints |
|:-------|:-----|:----------|
| `/api/auth` | public | register, login, logout, refresh, Google OAuth, password reset |
| `/api/customer` | customer (mostly) | products, categories, cart, wishlist, orders, reviews, coupons, profile, notifications, tickets |
| `/api/seller` | seller | products, variants, stock, store, Google Sheets, orders, returns, dashboard |
| `/api/admin` | admin | users, sellers, product moderation, categories, coupons, orders, analytics |
| `/api/delivery` | delivery | profile, location, available and active orders, delivery history |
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

`Backend/common-req.http` also lets you hand-test every route from VS Code with the REST Client extension.

---

## Deployment

| Part | Host | Notes |
|:-----|:-----|:------|
| **Frontend** | Vercel | Static Vite build — [easyshopify.vercel.app](https://easyshopify.vercel.app/) |
| **Backend** | Render | Node/Express with MongoDB Atlas; set `CLIENT_URL` to the frontend origin and register the Google OAuth callback URLs |

Production frontend builds read `VITE_API_BASE_URL` from `Frontend/.env.production`.

---

## Topics

`ecommerce` · `marketplace` · `multi-vendor` · `react` · `vite` · `nodejs` · `express` · `mongodb` · `mongoose` · `socket-io` · `jwt` · `razorpay` · `cloudinary` · `gemini-ai` · `google-sheets` · `full-stack`

---

## License

Released under the ISC License.

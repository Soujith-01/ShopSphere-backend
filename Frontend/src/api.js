// API client for the ShopSphere Express backend.
//
// Point VITE_API_BASE_URL at the server if it isn't on the default
// (e.g. in Frontend/.env:  VITE_API_BASE_URL=http://localhost:3000/api).
// CORS on the backend already allows http://localhost:5173.

const defaultUrl = import.meta.env.DEV
  ? 'http://localhost:3000/api'
  : 'https://shopsphere-backend-ilr1.onrender.com/api'

const envUrl = import.meta.env.VITE_API_BASE_URL || defaultUrl
export const API_BASE_URL = (
  envUrl.includes(':4000') ? defaultUrl : envUrl
).replace(/\/+$/, '')

function buildQuery(params = {}) {
  const qs = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') qs.set(key, value)
  }
  const s = qs.toString()
  return s ? `?${s}` : ''
}

async function request(path, { method = 'GET', body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`

  const res = await fetch(`${API_BASE_URL}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })

  let data = null
  try {
    data = await res.json()
  } catch {
    /* non-JSON response */
  }

  if (!res.ok) {
    const err = new Error(data?.message || `Request failed (${res.status})`)
    err.status = res.status
    err.data = data

    // A 401 on an authenticated request means the token is invalid or expired.
    // Notify the app so it can clear the session and ask the user to log in
    // again. (Login/register failures never reach this branch — they send no
    // token, and logout clears the session on purpose.)
    if (res.status === 401 && token && !path.startsWith('/auth/logout')) {
      window.dispatchEvent(new CustomEvent('shopsphere:session-expired'))
    }

    throw err
  }
  return data
}

// ─── Auth ───────────────────────────────────────────────────────────────────
// Field names MUST match Backend/APIS/auth/auth.js exactly:
//   register → { name, email, password, role, businessName?, businessType? }
//   login    → { email, password }
export const register = (payload) => request('/auth/register', { method: 'POST', body: payload })

// Delivery-agent registration: multipart/form-data with a licensePhoto file.
export const registerDelivery = (formData) =>
  requestFormData('/auth/register', formData)
export const login = (payload) => request('/auth/login', { method: 'POST', body: payload })
export const googleLogin = (credential) => request('/auth/google', { method: 'POST', body: { credential } })
export const logout = (token) => request('/auth/logout', { method: 'POST', token })
export const getMe = (token) => request('/auth/me', { token })

// Multipart request helper — used by delivery-agent registration which must
// upload the driving-license photo alongside the form fields.
async function requestFormData(path, formData, { token } = {}) {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: formData,
  })
  let data = null
  try {
    data = await res.json()
  } catch {
    /* non-JSON response */
  }
  if (!res.ok) {
    const err = new Error(data?.message || `Request failed (${res.status})`)
    err.status = res.status
    err.data = data
    throw err
  }
  return data
}

// ─── Auth session helpers ───────────────────────────────────────────────────
export const saveSession = (user, accessToken) => {
  localStorage.setItem('shopsphere_token', accessToken)
  localStorage.setItem('shopsphere_user', JSON.stringify(user))
}

export const clearSession = () => {
  localStorage.removeItem('shopsphere_token')
  localStorage.removeItem('shopsphere_user')
}

export const getSession = () => {
  const token = localStorage.getItem('shopsphere_token')
  if (!token) return null
  try {
    return { token, user: JSON.parse(localStorage.getItem('shopsphere_user') || 'null') }
  } catch {
    return { token, user: null }
  }
}

// ─── Products & categories (public) ─────────────────────────────────────────
export const getProducts = (tokenOrParams, maybeParams = {}) => {
  let token = undefined
  let params = {}
  if (typeof tokenOrParams === 'string') {
    token = tokenOrParams
    params = maybeParams || {}
  } else if (typeof tokenOrParams === 'object' && tokenOrParams !== null) {
    params = tokenOrParams
  }
  return request(`/customer/products${buildQuery(params)}`, { token })
}

export const getFeaturedProducts = (tokenOrLimit, maybeLimit = 12) => {
  let token = undefined
  let limit = 12
  if (typeof tokenOrLimit === 'string') {
    token = tokenOrLimit
    limit = typeof maybeLimit === 'number' ? maybeLimit : 12
  } else if (typeof tokenOrLimit === 'number') {
    limit = tokenOrLimit
  }
  return request(`/customer/products/featured${buildQuery({ limit })}`, { token })
}

export const getProductBySlug = (tokenOrSlug, maybeSlug) => {
  let token = undefined
  let slug = ''
  if (maybeSlug !== undefined) {
    token = typeof tokenOrSlug === 'string' ? tokenOrSlug : undefined
    slug = maybeSlug
  } else {
    slug = tokenOrSlug
  }
  return request(`/customer/products/${slug}`, { token })
}
export const getProductQA = (slug) =>
  request(`/customer/products/${slug}/qa`)
export const getCategories = () => request('/customer/categories')

// ─── Cart (protected) ───────────────────────────────────────────────────────
export const getCart = (token) => request('/customer/cart', { token })
export const addToCart = (token, body) =>
  request('/customer/cart', { method: 'POST', body, token })
export const updateCartItem = (token, itemId, quantity) =>
  request(`/customer/cart/${itemId}`, { method: 'PUT', body: { quantity }, token })
export const removeCartItem = (token, itemId) =>
  request(`/customer/cart/${itemId}`, { method: 'DELETE', token })
export const clearCart = (token) =>
  request('/customer/cart', { method: 'DELETE', token })

// ─── Wishlist (protected) ───────────────────────────────────────────────────
export const getWishlist = (token) => request('/customer/wishlist', { token })
export const toggleWishlist = (token, productId) =>
  request('/customer/wishlist/toggle', { method: 'POST', body: { productId }, token })

// ─── Coupons (protected) ────────────────────────────────────────────────────
export const applyCoupon = (token, code) =>
  request('/customer/coupons/apply', { method: 'POST', body: { code }, token })
export const removeCoupon = (token) =>
  request('/customer/coupons/remove', { method: 'DELETE', token })

// ─── Orders (protected) ─────────────────────────────────────────────────────
export const getOrders = (token, params = {}) =>
  request(`/customer/orders${buildQuery(params)}`, { token })
export const getOrder = (token, orderId) => request(`/customer/orders/${orderId}`, { token })
export const getParentOrders = (token, params = {}) =>
  request(`/customer/orders/parents${buildQuery(params)}`, { token })
export const cancelOrder = (token, orderId, reason = '') =>
  request(`/customer/orders/${orderId}/cancel`, { method: 'PUT', body: { reason }, token })
export const checkout = (token, body) =>
  request('/customer/orders/checkout', { method: 'POST', body, token })

// ─── Payments & Razorpay (protected) ────────────────────────────────────────
export const getRazorpayKey = (token) =>
  request('/customer/payments/key', { token })
export const createPaymentOrder = (token, body) =>
  request('/customer/payments/create-order', { method: 'POST', body, token })
export const verifyPayment = (token, body) =>
  request('/customer/payments/verify', { method: 'POST', body, token })
export const reportPaymentFailure = (token, body) =>
  request('/customer/payments/failure', { method: 'POST', body, token })

// ─── Users / profile / addresses (protected) ────────────────────────────────
export const getCustomerMe = (token) => request('/customer/users/me', { token })
export const updateCustomerMe = (token, body) =>
  request('/customer/users/me', { method: 'PUT', body, token })
export const addAddress = (token, body) =>
  request('/customer/users/me/addresses', { method: 'POST', body, token })
export const updateAddress = (token, addressId, body) =>
  request(`/customer/users/me/addresses/${addressId}`, { method: 'PUT', body, token })
export const deleteAddress = (token, addressId) =>
  request(`/customer/users/me/addresses/${addressId}`, { method: 'DELETE', token })
export const setDefaultAddress = (token, addressId) =>
  request(`/customer/users/me/addresses/${addressId}/default`, { method: 'PUT', token })

// ─── Reviews (protected) ────────────────────────────────────────────────────
export const createReview = (token, body) =>
  request('/customer/reviews', { method: 'POST', body, token })
export const getProductReviews = (token, productId, params = {}) =>
  request(`/customer/reviews/product/${productId}${buildQuery(params)}`, { token })

// ─── Notifications (protected) ──────────────────────────────────────────────
export const getNotifications = (token, params = {}) =>
  request(`/customer/notifications${buildQuery(params)}`, { token })
export const markNotificationRead = (token, notificationId) =>
  request(`/customer/notifications/${notificationId}/read`, { method: 'PUT', token })
export const markAllNotificationsRead = (token) =>
  request('/customer/notifications/read-all', { method: 'PUT', token })
export const deleteNotification = (token, notificationId) =>
  request(`/customer/notifications/${notificationId}`, { method: 'DELETE', token })

// ─── Seller: store (protected) ──────────────────────────────────────
export const sellerGetStore = (token) => request('/seller/store', { token })
export const sellerCreateStore = (token, body) =>
  request('/seller/store', { method: 'POST', body, token })
export const sellerUpdateStore = (token, body) =>
  request('/seller/store', { method: 'PUT', body, token })
// Re-share the store's Google Sheet with the seller's current email
// (used after the account email changes).
export const sellerReshareSheet = (token) =>
  request('/seller/store/sheet/reshare', { method: 'POST', token })
// The store's Google Sheet: its tabs (with gids) and ready-made deep links.
// `ordersUrl` opens the Orders tab — not the Products tab.
export const sellerGetSheets = (token) => request('/seller/sheets', { token })

// ─── Seller: products & variants (protected) ────────────────────────
export const sellerGetProducts = (token, params = {}) =>
  request(`/seller/products${buildQuery(params)}`, { token })
// Pull this seller's Google Sheet into the app: creates new rows and applies
// edits (price, stock, …) to products that already exist.
export const sellerSyncFromSheet = (token) =>
  request('/seller/products/import-from-sheet', { method: 'POST', token })
export const sellerGetProduct = (token, id) =>
  request(`/seller/products/${id}`, { token })
export const sellerCreateProduct = (token, body) =>
  request('/seller/products', { method: 'POST', body, token })
export const sellerUpdateProduct = (token, id, body) =>
  request(`/seller/products/${id}`, { method: 'PUT', body, token })
export const sellerUpdateProductStock = (token, id, stock) =>
  request(`/seller/products/${id}/stock`, { method: 'PUT', body: { stock }, token })
export const sellerDeleteProduct = (token, id) =>
  request(`/seller/products/${id}`, { method: 'DELETE', token })
export const sellerSubmitProduct = (token, id) =>
  request(`/seller/products/${id}/submit`, { method: 'POST', token })
export const sellerCreateVariant = (token, productId, body) =>
  request(`/seller/products/${productId}/variants`, { method: 'POST', body, token })
export const sellerUpdateVariant = (token, productId, variantId, body) =>
  request(`/seller/products/${productId}/variants/${variantId}`, { method: 'PUT', body, token })
export const sellerDeleteVariant = (token, productId, variantId) =>
  request(`/seller/products/${productId}/variants/${variantId}`, { method: 'DELETE', token })
export const sellerUpdateVariantStock = (token, productId, variantId, body) =>
  request(`/seller/products/${productId}/variants/${variantId}/stock`, { method: 'PUT', body, token })

// ─── Seller: orders (protected) ─────────────────────────────────────
export const sellerGetOrders = (token, params = {}) =>
  request(`/seller/orders${buildQuery(params)}`, { token })
export const sellerGetOrder = (token, orderId) =>
  request(`/seller/orders/${orderId}`, { token })
export const sellerUpdateOrderStatus = (token, orderId, body) =>
  request(`/seller/orders/${orderId}/status`, { method: 'PUT', body, token })
export const sellerCancelOrder = (token, orderId, reason = '') =>
  request(`/seller/orders/${orderId}/cancel`, { method: 'PUT', body: { reason }, token })

// ─── Seller: returns (protected) ────────────────────────────────────
export const sellerGetReturns = (token, params = {}) =>
  request(`/seller/returns${buildQuery(params)}`, { token })
export const sellerApproveReturn = (token, returnId, note = '') =>
  request(`/seller/returns/${returnId}/approve`, { method: 'PUT', body: { note }, token })
export const sellerRejectReturn = (token, returnId, note = '') =>
  request(`/seller/returns/${returnId}/reject`, { method: 'PUT', body: { note }, token })
export const sellerReceiveReturn = (token, returnId) =>
  request(`/seller/returns/${returnId}/receive`, { method: 'PUT', token })

// ─── Seller: dashboard & wallet (protected) ─────────────────────────
export const sellerGetDashboard = (token) => request('/seller/dashboard', { token })
export const sellerGetRecentOrders = (token) =>
  request('/seller/dashboard/recent-orders', { token })
export const sellerGetRevenueChart = (token, days = 14) =>
  request(`/seller/dashboard/revenue-chart${buildQuery({ days })}`, { token })
export const sellerGetWallet = (token) => request('/seller/wallet', { token })
export const sellerGetWalletTransactions = (token, params = {}) =>
  request(`/seller/wallet/transactions${buildQuery(params)}`, { token })
export const sellerGetWithdrawals = (token, params = {}) =>
  request(`/seller/wallet/withdrawals${buildQuery(params)}`, { token })
export const sellerWithdraw = (token, body) =>
  request('/seller/wallet/withdraw', { method: 'POST', body, token })

// ─── AI: seller description generator + Ask-AI chat (Gemini-backed) ─
export const generateDescriptionAI = (token, body) =>
  request('/ai/product-description', { method: 'POST', body, token })
export const chatDescriptionAI = (token, body) =>
  request('/ai/product-description/chat', { method: 'POST', body, token })
export const sellerProductBotAI = (token, body) =>
  request('/ai/seller/product-bot', { method: 'POST', body, token })

// ─── AI: search autocomplete & RAG semantic search (Gemini-backed) ───
export const getSearchSuggestions = (q, limit = 6) =>
  request(`/ai/search-suggestions${buildQuery({ q, limit })}`)
export const semanticSearchProducts = (params = {}) =>
  request(`/ai/search${buildQuery(params)}`)
export const chatShoppingAssistant = (body) =>
  request('/ai/shopping-chat', { method: 'POST', body })
export const getRecommendations = (token, params = {}) =>
  request(`/ai/recommendations${buildQuery(params)}`, { token })
export const recordAIEvent = (token, body) =>
  request('/ai/events', { method: 'POST', body, token })
export const getReviewSummary = (productId) =>
  request(`/ai/review-summary/${productId}`)
export const visualSearchProducts = (file, { category, page = 1, limit = 12 } = {}) => {
  const formData = new FormData()
  formData.append('image', file)
  if (category) formData.append('category', category)
  return requestFormData(`/ai/visual-search${buildQuery({ page, limit })}`, formData)
}

// ─── Customer: reviews (protected) ────────────────────────────────
export const getMyReview = (token, productId) =>
  request(`/customer/reviews/my/${productId}`, { token })
export const updateReview = (token, reviewId, body) =>
  request(`/customer/reviews/${reviewId}`, { method: 'PUT', body, token })
export const deleteReview = (token, reviewId) =>
  request(`/customer/reviews/${reviewId}`, { method: 'DELETE', token })
export const getMyReviews = (token, params = {}) =>
  request(`/customer/reviews/my${buildQuery(params)}`, { token })

// ─── Customer: returns (protected) ────────────────────────────────
export const getMyReturns = (token, params = {}) =>
  request(`/customer/returns${buildQuery(params)}`, { token })
export const getReturn = (token, returnId) =>
  request(`/customer/returns/${returnId}`, { token })
export const createReturn = (token, body) =>
  request('/customer/returns', { method: 'POST', body, token })

// ─── Customer: product conversations (protected) ────────────────────
export const customerGetConversations = (token) =>
  request('/customer/messages', { token })
export const customerGetConversationMessages = (token, id) =>
  request(`/customer/messages/${id}`, { token })
export const customerStartConversation = (token, body) =>
  request('/customer/messages', { method: 'POST', body, token })
export const customerSendMessage = (token, id, text) =>
  request(`/customer/messages/${id}`, { method: 'POST', body: { text }, token })

// ─── Seller: product conversations (protected) ───────────────────────
export const sellerGetConversations = (token) =>
  request('/seller/messages', { token })
export const sellerGetConversationMessages = (token, id) =>
  request(`/seller/messages/${id}`, { token })
export const sellerSendMessage = (token, id, text) =>
  request(`/seller/messages/${id}`, { method: 'POST', body: { text }, token })

// ─── Seller: image upload (multipart → Cloudinary) ───────────────────
// Sellers never type image URLs: the file goes to the API, the backend uploads
// it to Cloudinary and returns { url, publicId } for the product's image list.
export const sellerUploadImage = async (token, file) => {
  const formData = new FormData()
  formData.append('image', file)
  const res = await fetch(`${API_BASE_URL}/seller/products/upload-image`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: formData,
  })
  let data = null
  try {
    data = await res.json()
  } catch {
    /* non-JSON response */
  }
  if (!res.ok) {
    const err = new Error(data?.message || `Upload failed (${res.status})`)
    err.status = res.status
    err.data = data
    throw err
  }
  return data
}

// Delete photos that were uploaded but never attached to a product (the seller
// abandoned the form, or product creation failed). Best-effort cleanup.
export const sellerDiscardImages = (token, publicIds) =>
  request('/seller/products/discard-images', { method: 'POST', body: { publicIds }, token })

export const sellerUploadMultipleImages = async (token, files) => {
  const formData = new FormData()
  for (const f of files) {
    formData.append('images', f)
  }
  const res = await fetch(`${API_BASE_URL}/seller/uploads/multiple`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: formData,
  })
  let data = null
  try {
    data = await res.json()
  } catch {
    /* non-JSON response */
  }
  if (!res.ok) {
    const err = new Error(data?.message || `Upload failed (${res.status})`)
    err.status = res.status
    err.data = data
    throw err
  }
  return data
}

// ─── Seller: notifications (protected) ───────────────────────────────
export const sellerGetNotifications = (token, params = {}) =>
  request(`/seller/notifications${buildQuery(params)}`, { token })
export const sellerMarkNotificationRead = (token, notificationId) =>
  request(`/seller/notifications/${notificationId}/read`, { method: 'PUT', token })
export const sellerMarkAllNotificationsRead = (token) =>
  request('/seller/notifications/read-all', { method: 'PUT', token })
export const sellerDeleteNotification = (token, notificationId) =>
  request(`/seller/notifications/${notificationId}`, { method: 'DELETE', token })

// ─── Customer: support tickets (protected) ──────────────────────
export const createTicket = (token, body) =>
  request('/customer/support/tickets', { method: 'POST', body, token })
export const getMyTickets = (token, params = {}) =>
  request(`/customer/support/tickets${buildQuery(params)}`, { token })
export const getMyTicket = (token, ticketId) =>
  request(`/customer/support/tickets/${ticketId}`, { token })
export const replyToTicket = (token, ticketId, message) =>
  request(`/customer/support/tickets/${ticketId}/messages`, { method: 'POST', body: { message }, token })

// ─── Support agent: tickets (protected) ─────────────────────────────
export const supportGetStats = (token) => request('/support/stats', { token })
export const supportGetTickets = (token, params = {}) =>
  request(`/support/tickets${buildQuery(params)}`, { token })
export const supportGetTicket = (token, ticketId) =>
  request(`/support/tickets/${ticketId}`, { token })
export const supportAssignTicket = (token, ticketId, agentId = null) =>
  request(`/support/tickets/${ticketId}/assign`, { method: 'PUT', body: { agentId }, token })
export const supportReplyTicket = (token, ticketId, message) =>
  request(`/support/tickets/${ticketId}/messages`, { method: 'POST', body: { message }, token })
export const supportUpdateTicketStatus = (token, ticketId, body) =>
  request(`/support/tickets/${ticketId}/status`, { method: 'PUT', body, token })
export const supportUpdateTicketPriority = (token, ticketId, priority) =>
  request(`/support/tickets/${ticketId}/priority`, { method: 'PUT', body: { priority }, token })

// ─── Support agent: notifications (protected) ────────────────────────
export const supportGetNotifications = (token, params = {}) =>
  request(`/support/notifications${buildQuery(params)}`, { token })
export const supportMarkNotificationRead = (token, notificationId) =>
  request(`/support/notifications/${notificationId}/read`, { method: 'PUT', token })
export const supportMarkAllNotificationsRead = (token) =>
  request('/support/notifications/read-all', { method: 'PUT', token })
export const supportDeleteNotification = (token, notificationId) =>
  request(`/support/notifications/${notificationId}`, { method: 'DELETE', token })

// ─── Admin: analytics (protected) ────────────────────────────────────
export const adminGetOverview = (token) => request('/admin/analytics', { token })
export const adminGetRevenueChart = (token, days = 30) =>
  request(`/admin/analytics/revenue${buildQuery({ days })}`, { token })
export const adminGetTopSellers = (token, limit = 10) =>
  request(`/admin/analytics/top-sellers${buildQuery({ limit })}`, { token })
export const adminGetTopProducts = (token, limit = 10) =>
  request(`/admin/analytics/top-products${buildQuery({ limit })}`, { token })

// ─── Admin: users (protected) ────────────────────────────────────────
export const adminGetUserStats = (token) => request('/admin/users/stats', { token })
export const adminGetUsers = (token, params = {}) =>
  request(`/admin/users${buildQuery(params)}`, { token })
export const adminGetUser = (token, userId) => request(`/admin/users/${userId}`, { token })
export const adminUpdateUser = (token, userId, body) =>
  request(`/admin/users/${userId}`, { method: 'PUT', body, token })
export const adminDeactivateUser = (token, userId) =>
  request(`/admin/users/${userId}/deactivate`, { method: 'PUT', token })
export const adminActivateUser = (token, userId) =>
  request(`/admin/users/${userId}/activate`, { method: 'PUT', token })
export const requestActivation = (email) =>
  request('/auth/request-activation', { method: 'POST', body: { email } })

// ─── Admin: sellers (protected) ──────────────────────────────────────
export const adminGetSellers = (token, params = {}) =>
  request(`/admin/sellers${buildQuery(params)}`, { token })
export const adminGetSeller = (token, sellerId) => request(`/admin/sellers/${sellerId}`, { token })
export const adminVerifySeller = (token, sellerId) =>
  request(`/admin/sellers/${sellerId}/verify`, { method: 'PUT', token })
export const adminRejectSeller = (token, sellerId, reason) =>
  request(`/admin/sellers/${sellerId}/reject`, { method: 'PUT', body: { reason }, token })
export const adminDeactivateSeller = (token, sellerId) =>
  request(`/admin/sellers/${sellerId}/deactivate`, { method: 'PUT', token })
export const adminActivateSeller = (token, sellerId) =>
  request(`/admin/sellers/${sellerId}/activate`, { method: 'PUT', token })

// ─── Admin: delivery agents (protected) ────────────────────────
export const adminGetDeliveryAgents = (token, params = {}) =>
  request(`/admin/delivery${buildQuery(params)}`, { token })
export const adminGetDeliveryAgent = (token, userId) =>
  request(`/admin/delivery/${userId}`, { token })
export const adminVerifyDeliveryAgent = (token, userId) =>
  request(`/admin/delivery/${userId}/verify`, { method: 'PUT', token })
export const adminRejectDeliveryAgent = (token, userId, reason) =>
  request(`/admin/delivery/${userId}/reject`, { method: 'PUT', body: { reason }, token })
export const adminDeactivateDeliveryAgent = (token, userId) =>
  request(`/admin/delivery/${userId}/deactivate`, { method: 'PUT', token })
export const adminActivateDeliveryAgent = (token, userId) =>
  request(`/admin/delivery/${userId}/activate`, { method: 'PUT', token })
export const adminDeleteDeliveryAgent = (token, userId) =>
  request(`/admin/delivery/${userId}`, { method: 'DELETE', token })

// ─── Admin: products (protected) ─────────────────────────────────────
export const adminGetProducts = (token, params = {}) =>
  request(`/admin/products${buildQuery(params)}`, { token })
export const adminGetModerationQueue = (token, params = {}) =>
  request(`/admin/products/moderation${buildQuery(params)}`, { token })
export const adminApproveProduct = (token, productId) =>
  request(`/admin/products/${productId}/approve`, { method: 'PUT', token })
export const adminRejectProduct = (token, productId, reason = '') =>
  request(`/admin/products/${productId}/reject`, { method: 'PUT', body: { reason }, token })
export const adminToggleFeaturedProduct = (token, productId) =>
  request(`/admin/products/${productId}/featured`, { method: 'PUT', token })

// ─── Admin: categories (protected) ───────────────────────────────────
export const adminGetCategories = (token, params = {}) =>
  request(`/admin/categories${buildQuery(params)}`, { token })
export const adminCreateCategory = (token, body) =>
  request('/admin/categories', { method: 'POST', body, token })
export const adminUpdateCategory = (token, categoryId, body) =>
  request(`/admin/categories/${categoryId}`, { method: 'PUT', body, token })
export const adminDeleteCategory = (token, categoryId) =>
  request(`/admin/categories/${categoryId}`, { method: 'DELETE', token })

// ─── Admin: coupons (protected) ──────────────────────────────────────
export const adminGetCoupons = (token, params = {}) =>
  request(`/admin/coupons${buildQuery(params)}`, { token })
export const adminCreateCoupon = (token, body) =>
  request('/admin/coupons', { method: 'POST', body, token })
export const adminUpdateCoupon = (token, couponId, body) =>
  request(`/admin/coupons/${couponId}`, { method: 'PUT', body, token })
export const adminToggleCoupon = (token, couponId) =>
  request(`/admin/coupons/${couponId}/toggle`, { method: 'PUT', token })
export const adminDeleteCoupon = (token, couponId) =>
  request(`/admin/coupons/${couponId}`, { method: 'DELETE', token })

// ─── Admin: notifications (protected) ────────────────────────────────
export const adminGetNotifications = (token, params = {}) =>
  request(`/admin/notifications${buildQuery(params)}`, { token })
export const adminMarkNotificationRead = (token, notificationId) =>
  request(`/admin/notifications/${notificationId}/read`, { method: 'PUT', token })
export const adminMarkAllNotificationsRead = (token) =>
  request('/admin/notifications/read-all', { method: 'PUT', token })
export const adminDeleteNotification = (token, notificationId) =>
  request(`/admin/notifications/${notificationId}`, { method: 'DELETE', token })

// ─── Admin: orders (protected) ───────────────────────────────────────
export const adminGetOrderStats = (token) => request('/admin/orders/stats', { token })
export const adminGetOrders = (token, params = {}) =>
  request(`/admin/orders${buildQuery(params)}`, { token })
export const adminGetOrder = (token, orderId) => request(`/admin/orders/${orderId}`, { token })

// ─── Admin: returns (protected) ───────────────────────────────────────
export const adminGetReturnStats = (token) => request('/admin/returns/stats', { token })
export const adminGetReturns = (token, params = {}) =>
  request(`/admin/returns${buildQuery(params)}`, { token })
export const adminGetReturn = (token, returnId) => request(`/admin/returns/${returnId}`, { token })

// ─── Delivery partner (protected) ────────────────────────────────────
export const deliveryGetStats = (token) => request('/delivery/stats', { token })
export const deliveryGetAvailable = (token, params = {}) =>
  request(`/delivery/orders/available${buildQuery(params)}`, { token })
export const deliveryGetActive = (token) => request('/delivery/orders/active', { token })
export const deliveryGetAssigned = (token) => request('/delivery/orders/assigned', { token })
export const deliveryGetHistory = (token, params = {}) =>
  request(`/delivery/orders/history${buildQuery(params)}`, { token })
export const deliveryAcceptOrder = (token, orderId) =>
  request(`/delivery/orders/${orderId}/accept`, { method: 'PUT', token })
export const deliveryStartOrder = (token, orderId) =>
  request(`/delivery/orders/${orderId}/start`, { method: 'PUT', token })
export const deliveryDeliverOrder = (token, orderId, note = '') =>
  request(`/delivery/orders/${orderId}/deliver`, { method: 'PUT', body: { note }, token })
export const deliveryUpdateProfile = (token, body) =>
  request('/delivery/profile', { method: 'PUT', body, token })
export const deliveryUpdateLocation = (token, coordinates) =>
  request('/delivery/location', { method: 'PUT', body: { coordinates }, token })

// ─── Delivery partner: returns (protected) ───────────────────────────
export const deliveryGetActiveReturns = (token) => request('/delivery/returns/active', { token })
export const deliveryGetAvailableReturns = (token, params = {}) =>
  request(`/delivery/returns/available${buildQuery(params)}`, { token })
export const deliveryAcceptReturn = (token, returnId) =>
  request(`/delivery/returns/${returnId}/accept`, { method: 'PUT', token })
export const deliveryPickupReturn = (token, returnId, body = {}) =>
  request(`/delivery/returns/${returnId}/pickup`, { method: 'PUT', body, token })
export const deliveryReturnToStore = (token, returnId, body = {}) =>
  request(`/delivery/returns/${returnId}/return-to-store`, { method: 'PUT', body, token })


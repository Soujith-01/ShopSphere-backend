import { useEffect, useRef, useState } from 'react'
import { Sparkles, X, Send } from 'lucide-react'
import { chatShoppingAssistant } from '../../api.js'
import { formatINR, productImageUrl } from '../../format.js'

const STARTER_PROMPTS = [
  'Wireless headphones under ₹3,000',
  'Running shoes for daily jogging',
  'Gifts under ₹1,500',
]

export default function ShoppingAssistantDrawer({ open, onClose, category, onSelectProduct }) {
  const [messages, setMessages] = useState([
    {
      role: 'assistant',
      content: 'Hi! Tell me what you are looking for (budget, use case, or style) and I will find matching products from our catalog.',
      products: [],
    },
  ])
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const endRef = useRef(null)

  useEffect(() => {
    if (open) {
      endRef.current?.scrollIntoView({ behavior: 'smooth' })
    }
  }, [open, messages])

  if (!open) return null

  const sendMessage = async (text) => {
    const trimmed = (text ?? input).trim()
    if (!trimmed || sending) return

    const userMsg = { role: 'user', content: trimmed }
    const nextHistory = messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-10)
      .map((m) => ({ role: m.role, content: m.content }))

    setMessages((prev) => [...prev, userMsg])
    setInput('')
    setSending(true)

    try {
      const res = await chatShoppingAssistant({
        message: trimmed,
        history: nextHistory,
        category: category || undefined,
      })
      const data = res.data || {}
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: data.reply || 'Here are some matching products.',
          products: data.products || [],
        },
      ])
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: err.message || 'Sorry, I could not reach the assistant right now.',
          products: [],
        },
      ])
    } finally {
      setSending(false)
    }
  }

  const handleSubmit = (e) => {
    e.preventDefault()
    sendMessage()
  }

  return (
    <aside className="ai-drawer" aria-label="AI Shopping Assistant">
      <div className="ai-drawer-head">
        <div className="ai-drawer-title">
          <Sparkles size={16} />
          <span>Eazy AI Assistant</span>
        </div>
        <button type="button" className="btn btn-sm btn-secondary" onClick={onClose} aria-label="Close assistant">
          <X size={15} />
        </button>
      </div>

      <div className="ai-drawer-body">
        {messages.map((m, idx) => (
          <div key={idx} className={`ai-msg ai-msg-${m.role}`}>
            <div className="ai-msg-bubble">{m.content}</div>
            {m.products?.length > 0 && (
              <div className="ai-msg-products">
                {m.products.map((p) => {
                  const img = productImageUrl(p)
                  return (
                    <button
                      key={p._id}
                      type="button"
                      className="ai-mini-card"
                      onClick={() => onSelectProduct(p)}
                    >
                      {img ? (
                        <img src={img} alt={p.name} className="ai-mini-img" />
                      ) : (
                        <div className="ai-mini-img ai-mini-placeholder">🛍️</div>
                      )}
                      <div className="ai-mini-info">
                        <div className="ai-mini-name">{p.name}</div>
                        <div className="ai-mini-price">{formatINR(p.price)}</div>
                        {p.ragReason && <div className="ai-mini-reason">{p.ragReason}</div>}
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        ))}

        {messages.length === 1 && (
          <div className="ai-starters">
            {STARTER_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                className="ai-starter-chip"
                onClick={() => sendMessage(prompt)}
              >
                {prompt}
              </button>
            ))}
          </div>
        )}

        {sending && (
          <div className="ai-msg ai-msg-assistant">
            <div className="ai-msg-bubble">Searching catalog…</div>
          </div>
        )}
        <div ref={endRef} />
      </div>

      <form className="ai-drawer-form" onSubmit={handleSubmit}>
        <input
          type="text"
          placeholder="Ask for products, budgets, or styles…"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          disabled={sending}
        />
        <button type="submit" className="btn btn-primary btn-sm" disabled={sending || !input.trim()}>
          <Send size={14} />
        </button>
      </form>
    </aside>
  )
}

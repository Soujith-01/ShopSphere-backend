import { useEffect, useRef, useState } from 'react'
import { Sparkles, Send, ImagePlus, X, CheckCircle2 } from 'lucide-react'
import { sellerProductBotAI, sellerUploadImage } from '../../api.js'
import { downscaleImageFile } from '../../imageResize.js'
import { formatINR } from '../../format.js'
import { useToast } from '../../toast.js'
import Spinner from '../Spinner.jsx'

const STARTERS = [
  'Add Boat Rockerz 255 Bluetooth Earphones for ₹1299, 25 in stock, under Audio & Headphones',
  'Add Nike Air Running Shoes, price ₹3499, stock 15, category Shoes, lightweight mesh',
]

export default function SellerProductBotModal({ token, onClose, onCreated }) {
  const toast = useToast()
  const [messages, setMessages] = useState([
    {
      role: 'assistant',
      content:
        'Tell me the product you want to list (name, price in ₹, stock, and category). I will create it and publish it live right away!',
      createdProduct: null,
    },
  ])
  const [input, setInput] = useState('')
  const [images, setImages] = useState([])
  const [uploading, setUploading] = useState(false)
  const [sending, setSending] = useState(false)
  const fileRef = useRef(null)
  const endRef = useRef(null)

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  const handleImagePick = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setUploading(true)
    try {
      const scaled = await downscaleImageFile(file)
      const res = await sellerUploadImage(token, scaled)
      if (res.data?.url) {
        setImages((prev) => [...prev, res.data])
        toast.success('Photo attached ✓')
      }
    } catch (err) {
      toast.error(err.message || 'Image upload failed')
    } finally {
      setUploading(false)
    }
  }

  const sendMessage = async (text) => {
    const trimmed = (text ?? input).trim()
    if (!trimmed || sending) return

    const history = messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-8)
      .map((m) => ({ role: m.role, content: m.content }))

    setMessages((prev) => [...prev, { role: 'user', content: trimmed }])
    setInput('')
    setSending(true)

    try {
      const res = await sellerProductBotAI(token, {
        message: trimmed,
        history,
        images,
      })
      const data = res.data || {}
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: data.reply || 'Done!',
          createdProduct: data.created ? data.product : null,
          categoryName: data.categoryName || '',
        },
      ])
      if (data.created) {
        toast.success(`"${data.product?.name}" is now live!`)
        setImages([])
        onCreated?.()
      }
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: err.message || 'Could not process that request right now.',
          createdProduct: null,
        },
      ])
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-md" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Sparkles size={18} />
            <h2 style={{ margin: 0 }}>AI Product Bot</h2>
          </div>
          <button type="button" className="btn btn-sm btn-secondary" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div className="ai-drawer-body" style={{ maxHeight: 380, minHeight: 240 }}>
          {messages.map((m, idx) => (
            <div key={idx} className={`ai-msg ai-msg-${m.role}`}>
              <div className="ai-msg-bubble" style={{ whiteSpace: 'pre-line' }}>{m.content}</div>
              {m.createdProduct && (
                <div className="rag-summary-banner" style={{ margin: '4px 0 0', width: '100%' }}>
                  <div className="rag-summary-head">
                    <CheckCircle2 size={15} color="#16a34a" />
                    <strong style={{ fontSize: '0.88rem' }}>{m.createdProduct.name}</strong>
                    <span className="badge badge-success">Active &amp; Visible</span>
                  </div>
                  <p className="muted small" style={{ margin: 0 }}>
                    {formatINR(m.createdProduct.price)} · {m.createdProduct.stock} in stock
                    {m.categoryName ? ` · ${m.categoryName}` : ''}
                  </p>
                </div>
              )}
            </div>
          ))}

          {messages.length === 1 && (
            <div className="ai-starters">
              {STARTERS.map((s) => (
                <button key={s} type="button" className="ai-starter-chip" onClick={() => sendMessage(s)}>
                  {s}
                </button>
              ))}
            </div>
          )}

          {sending && (
            <div className="ai-msg ai-msg-assistant">
              <div className="ai-msg-bubble"><Spinner small /> Creating product…</div>
            </div>
          )}
          <div ref={endRef} />
        </div>

        {images.length > 0 && (
          <div style={{ display: 'flex', gap: 8, padding: '6px 12px', flexWrap: 'wrap' }}>
            {images.map((img, i) => (
              <div key={i} style={{ position: 'relative' }}>
                <img src={img.url} alt="Attached" style={{ width: 44, height: 44, borderRadius: 6, objectFit: 'cover' }} />
                <button
                  type="button"
                  onClick={() => setImages((prev) => prev.filter((_, idx) => idx !== i))}
                  style={{ position: 'absolute', top: -6, right: -6, borderRadius: '50%', border: '1px solid var(--border)', background: 'var(--surface)', width: 18, height: 18, fontSize: 10, cursor: 'pointer' }}
                  aria-label="Remove photo"
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}

        <form
          className="ai-drawer-form"
          onSubmit={(e) => {
            e.preventDefault()
            sendMessage()
          }}
        >
          <input
            ref={fileRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            style={{ display: 'none' }}
            onChange={handleImagePick}
          />
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            title="Attach product photo"
            disabled={uploading || sending}
            onClick={() => fileRef.current?.click()}
          >
            {uploading ? <Spinner small /> : <ImagePlus size={15} />}
          </button>
          <input
            type="text"
            placeholder="e.g. Add Wireless Mouse for ₹799, 20 in stock, under Electronics…"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={sending}
          />
          <button type="submit" className="btn btn-primary btn-sm" disabled={sending || !input.trim()}>
            <Send size={14} />
          </button>
        </form>
      </div>
    </div>
  )
}

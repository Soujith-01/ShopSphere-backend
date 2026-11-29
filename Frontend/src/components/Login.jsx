import { useState, useEffect } from 'react'
import {
  ArrowLeft,
  Mail,
  Lock,
  Eye,
  EyeOff,
  Sparkles,
  CheckCircle2,
  AlertCircle,
  HelpCircle,
} from 'lucide-react'
import { login, saveSession, requestActivation } from '../api.js'
import { navigate } from '../router.js'
import { useToast } from '../toast.js'
import Spinner from './Spinner.jsx'
import AuthPromoSide from './auth/AuthPromoSide.jsx'
import GoogleAuthButton from './GoogleAuthButton.jsx'
import '../glassAuth.css'

export default function Login({ onSwitchToRegister, onAuthed, onBack }) {
  const toast = useToast()
  const [pendingSeller, setPendingSeller] = useState(false) // 'pending' | 'rejected' | false
  const [deactivated, setDeactivated] = useState(null)
  const [requestSent, setRequestSent] = useState(false)
  const [requesting, setRequesting] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [fieldErrors, setFieldErrors] = useState({})
  const [submitting, setSubmitting] = useState(false)

  // Check for error in query parameters (e.g. redirected from OAuth failure)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const err = params.get('error')
    if (err) {
      toast.error(decodeURIComponent(err))
      // Clean query string from URL without refreshing
      window.history.replaceState({}, document.title, window.location.pathname)
    }
  }, [])

  const handleBack = () => {
    if (onBack) {
      onBack()
    } else {
      navigate('/')
    }
  }

  const clearFieldError = (key) => {
    setFieldErrors((prev) => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    setFieldErrors({})

    const nextErrors = {}
    if (!email.trim()) {
      nextErrors.email = 'Email address is required.'
    } else if (!/^\S+@\S+\.\S+$/.test(email.trim())) {
      nextErrors.email = 'Please enter a valid email address.'
    }
    if (!password) {
      nextErrors.password = 'Password is required.'
    }
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors)
      return
    }

    try {
      setSubmitting(true)
      const res = await login({ email: email.trim(), password })
      saveSession(res.data.user, res.data.accessToken)
      toast.success('✨ Welcome back to Eazy!')
      onAuthed?.({ token: res.data.accessToken, user: res.data.user })
    } catch (err) {
      if (err.status === 403 && err.message?.includes('pending admin approval')) {
        setPendingSeller('pending')
      } else if (err.status === 403 && err.message?.includes('rejected')) {
        setPendingSeller('rejected')
      } else if (err.status === 403 && err.message?.includes('deactivated')) {
        setDeactivated(email.trim())
      } else {
        toast.error(err.message || 'Login failed. Please check your credentials.')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleRequestActivation = async () => {
    if (!deactivated) return
    try {
      setRequesting(true)
      await requestActivation(deactivated)
      setRequestSent(true)
      toast.success('Reactivation request sent to admin team')
    } catch (err) {
      toast.error(err.message || 'Failed to send request')
    } finally {
      setRequesting(false)
    }
  }

  return (
    <div className="glass-auth-page">
      <div className="glass-auth-container">
        {/* Left Side: Rich Promotional Section */}
        <AuthPromoSide mode="login" />

        {/* Right Side: Glass Form Container */}
        <div className="glass-form-side">
          <div className="glass-form-wrapper">
            {/* Top Back Navigation Bar */}
            <div className="glass-top-back-nav">
              <button type="button" className="glass-back-btn" onClick={handleBack}>
                <ArrowLeft size={15} /> Back to Store
              </button>
              <div className="glass-mobile-brand-wrap" onClick={handleBack} role="button" tabIndex={0}>
                <img src="/eazy-logo.png" alt="Eazy Logo" className="brand-logo-img mobile-brand-logo-img" />
                <span className="glass-mobile-brand">Eazy</span>
              </div>
            </div>

            {/* Status Case 1: Account Deactivated */}
            {deactivated ? (
              <div className="glass-status-card">
                <div className="glass-status-emoji-badge">🚫</div>
                <h2 className="glass-form-title">
                  {requestSent ? 'Request Submitted' : 'Account Deactivated'}
                </h2>
                <p className="glass-form-subtitle">
                  {requestSent
                    ? "Your reactivation request has been sent to the admin team. You'll receive an email once activated."
                    : 'Your account was deactivated. Request a review from our admin team below.'}
                </p>

                <ul className="glass-steps-list">
                  <li className="glass-step-item">
                    <CheckCircle2 size={16} color="#10b981" /> Reactivation request queued
                  </li>
                  <li className="glass-step-item">
                    <Sparkles size={16} color="#0d9488" /> Admin verification in progress
                  </li>
                </ul>

                {!requestSent ? (
                  <button
                    type="button"
                    className="glass-submit-btn"
                    onClick={handleRequestActivation}
                    disabled={requesting}
                  >
                    {requesting ? <><Spinner small /> Submitting…</> : 'Request Reactivation'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="glass-submit-btn"
                    onClick={() => {
                      setDeactivated(null)
                      setRequestSent(false)
                    }}
                  >
                    Return to Log In
                  </button>
                )}
              </div>
            ) : pendingSeller ? (
              /* Status Case 2: Pending Seller Approval */
              <div className="glass-status-card">
                <div className="glass-status-emoji-badge">
                  {pendingSeller === 'rejected' ? '⛔' : '⏳'}
                </div>
                <h2 className="glass-form-title">
                  {pendingSeller === 'rejected' ? 'Application Rejected' : 'Approval In Progress'}
                </h2>
                <p className="glass-form-subtitle">
                  {pendingSeller === 'rejected'
                    ? 'Your seller application was not approved. Please reach out to customer support.'
                    : 'Your seller store application is currently under review by our onboarding team.'}
                </p>

                <ul className="glass-steps-list">
                  <li className="glass-step-item">
                    <CheckCircle2 size={16} color="#10b981" /> Registration received
                  </li>
                  <li className="glass-step-item">
                    <Sparkles size={16} color="#0d9488" /> KYC document verification
                  </li>
                  <li className="glass-step-item">
                    <Lock size={16} color="#64748b" /> Seller dashboard unlocked upon approval
                  </li>
                </ul>

                <button
                  type="button"
                  className="glass-submit-btn"
                  onClick={() => setPendingSeller(false)}
                >
                  Back to Log In
                </button>
              </div>
            ) : (
              /* Normal Login Form */
              <>
                <div className="glass-form-header">
                  <h2 className="glass-form-title">Welcome back</h2>
                  <p className="glass-form-subtitle">
                    Enter your credentials to access your cart, orders, and saved wishlist.
                  </p>
                </div>

                {/* Google Quick Login */}
                <GoogleAuthButton
                  mode="signin"
                  text="Continue with Google"
                  onAuthed={onAuthed}
                />

                <div className="glass-divider">
                  <span>or continue with email</span>
                </div>

                <form onSubmit={handleSubmit} className="glass-form" noValidate>
                  {/* Email Field */}
                  <div className="glass-field-group">
                    <label className="glass-field-label" htmlFor="login-email">
                      Email Address
                    </label>
                    <div className="glass-input-wrapper">
                      <Mail size={17} className="glass-input-icon" />
                      <input
                        id="login-email"
                        type="email"
                        value={email}
                        onChange={(e) => {
                          setEmail(e.target.value)
                          clearFieldError('email')
                        }}
                        placeholder="jane@example.com"
                        required
                        autoComplete="email"
                        className={`glass-input ${fieldErrors.email ? 'error' : ''}`}
                      />
                    </div>
                    {fieldErrors.email && (
                      <span className="glass-field-error">{fieldErrors.email}</span>
                    )}
                  </div>

                  {/* Password Field */}
                  <div className="glass-field-group">
                    <div className="glass-field-label">
                      <label htmlFor="login-password">Password</label>
                      <button
                        type="button"
                        className="glass-link-btn"
                        onClick={() =>
                          toast.info('Password reset instructions will be sent to your registered email.')
                        }
                      >
                        Forgot password?
                      </button>
                    </div>
                    <div className="glass-input-wrapper">
                      <Lock size={17} className="glass-input-icon" />
                      <input
                        id="login-password"
                        type={showPassword ? 'text' : 'password'}
                        value={password}
                        onChange={(e) => {
                          setPassword(e.target.value)
                          clearFieldError('password')
                        }}
                        placeholder="••••••••••••"
                        required
                        autoComplete="current-password"
                        className={`glass-input ${fieldErrors.password ? 'error' : ''}`}
                      />
                      <button
                        type="button"
                        className="glass-input-toggle-btn"
                        onClick={() => setShowPassword(!showPassword)}
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                      >
                        {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                      </button>
                    </div>
                    {fieldErrors.password && (
                      <span className="glass-field-error">{fieldErrors.password}</span>
                    )}
                  </div>

                  {/* Submit Button */}
                  <button
                    className="glass-submit-btn"
                    type="submit"
                    disabled={submitting}
                  >
                    {submitting ? (
                      <>
                        <Spinner small /> Authenticating…
                      </>
                    ) : (
                      'Sign In to Account'
                    )}
                  </button>
                </form>

                <p className="glass-form-footer">
                  New to Eazy?{' '}
                  <button
                    type="button"
                    className="glass-link-btn"
                    onClick={onSwitchToRegister}
                  >
                    Create an account
                  </button>
                </p>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

import { useEffect, useRef, useState } from 'react'
import { googleLogin, saveSession, API_BASE_URL } from '../api.js'
import { useToast } from '../toast.js'
import Spinner from './Spinner.jsx'

const GOOGLE_CLIENT_ID =
  import.meta.env.VITE_GOOGLE_CLIENT_ID ||
  '412089804621-0iikus4843fqomdeveh3nchg4qp58a49.apps.googleusercontent.com'

export default function GoogleAuthButton({
  text = 'Continue with Google',
  mode = 'signin', // 'signin' | 'signup'
  onAuthed,
  disabled = false,
}) {
  const toast = useToast()
  const btnRef = useRef(null)
  const [loading, setLoading] = useState(false)
  const [gisLoaded, setGisLoaded] = useState(false)

  // Handle GIS credential response (JWT idToken from Google)
  const handleCredentialResponse = async (response) => {
    if (!response?.credential) {
      toast.error('Google Sign-In failed: No credential received')
      return
    }

    try {
      setLoading(true)
      toast.info('Verifying Google account...')
      const res = await googleLogin(response.credential)

      if (res.data?.user && res.data?.accessToken) {
        saveSession(res.data.user, res.data.accessToken)
        toast.success(`✨ Welcome${res.data.user.name ? `, ${res.data.user.name}` : ''}!`)
        onAuthed?.({ token: res.data.accessToken, user: res.data.user })
      } else {
        throw new Error('Unexpected response format from server')
      }
    } catch (err) {
      console.error('Google login error:', err)
      toast.error(err.message || 'Google authentication failed. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  // Initialize Google Identity Services
  useEffect(() => {
    let checkTimer = null

    const initializeGis = () => {
      if (window.google?.accounts?.id) {
        try {
          window.google.accounts.id.initialize({
            client_id: GOOGLE_CLIENT_ID,
            callback: handleCredentialResponse,
            auto_select: false,
            cancel_on_tap_outside: true,
          })

          if (btnRef.current) {
            // Render GIS official button into container
            window.google.accounts.id.renderButton(btnRef.current, {
              theme: 'outline',
              size: 'large',
              type: 'standard',
              shape: 'rectangular',
              text: mode === 'signup' ? 'signup_with' : 'continue_with',
              logo_alignment: 'left',
              width: '100%',
            })
          }
          setGisLoaded(true)
        } catch (err) {
          console.warn('Google Identity Services initialization notice:', err)
        }
      }
    }

    if (window.google?.accounts?.id) {
      initializeGis()
    } else {
      // Check every 250ms for up to 3s for script load
      let tries = 0
      checkTimer = setInterval(() => {
        tries++
        if (window.google?.accounts?.id) {
          clearInterval(checkTimer)
          initializeGis()
        } else if (tries > 12) {
          clearInterval(checkTimer)
        }
      }, 250)
    }

    return () => {
      if (checkTimer) clearInterval(checkTimer)
    }
  }, [mode])

  // Fallback direct click: if GIS button wasn't clicked or user clicks our styled button
  const handleFallbackClick = () => {
    if (loading || disabled) return

    // If GIS is ready, try prompt first
    if (window.google?.accounts?.id) {
      try {
        window.google.accounts.id.prompt((notification) => {
          if (notification.isNotDisplayed() || notification.isSkippedMoment()) {
            // Fallback to OAuth redirect URL
            toast.info('Connecting to Google OAuth...')
            const clientUrl = window.location.origin
            window.location.href = `${API_BASE_URL}/auth/google?clientUrl=${encodeURIComponent(clientUrl)}`
          }
        })
        return
      } catch (e) {
        console.warn('GIS prompt exception, falling back to redirect:', e)
      }
    }

    // Direct OAuth redirect
    toast.info('Connecting to Google OAuth...')
    const clientUrl = window.location.origin
    window.location.href = `${API_BASE_URL}/auth/google?clientUrl=${encodeURIComponent(clientUrl)}`
  }

  return (
    <div className="glass-google-auth-wrapper" style={{ width: '100%', position: 'relative' }}>
      {/* Hidden/rendered GIS container for native Google popup trigger */}
      <div
        ref={btnRef}
        style={{
          display: gisLoaded ? 'block' : 'none',
          width: '100%',
          overflow: 'hidden',
          borderRadius: '14px',
        }}
      />

      {/* Custom styled glass button when GIS is loading or as fallback */}
      {!gisLoaded && (
        <button
          type="button"
          className="glass-google-btn"
          onClick={handleFallbackClick}
          disabled={disabled || loading}
        >
          {loading ? (
            <>
              <Spinner small /> <span>Connecting to Google…</span>
            </>
          ) : (
            <>
              <svg className="glass-google-svg" viewBox="0 0 24 24">
                <path
                  fill="#4285F4"
                  d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                />
                <path
                  fill="#34A853"
                  d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
                />
                <path
                  fill="#EA4335"
                  d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
                />
              </svg>
              <span>{text}</span>
            </>
          )}
        </button>
      )}
    </div>
  )
}

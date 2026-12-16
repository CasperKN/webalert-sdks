'use client'
import { capture } from '@webalert/browser'
import { Component, type ErrorInfo, type ReactNode } from 'react'

export interface ErrorBoundaryProps {
  children?: ReactNode
  /** What to show instead of what failed. */
  fallback?: ReactNode | ((props: { error: unknown; reset: () => void }) => ReactNode)
}

/** Shows `fallback` in place of what failed inside it, and sends the error. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, { failed: boolean; error?: unknown }> {
  state: { failed: boolean; error?: unknown } = { failed: false }

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, error }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    onCaughtError(error, info, false)
  }

  reset = (): void => this.setState({ failed: false, error: undefined })

  render(): ReactNode {
    const { children, fallback = null } = this.props
    if (!this.state.failed) return children
    return typeof fallback === 'function' ? fallback({ error: this.state.error, reset: this.reset }) : fallback
  }
}

/**
 * React 19, for errors your own error boundaries catch: createRoot(element, { onCaughtError }). Those nothing catches
 * are found by themselves.
 */
export function onCaughtError(error: unknown, info?: { componentStack?: string | null }, log: unknown = true): void {
  capture(error, { extra: info && info.componentStack ? { components: info.componentStack.trim() } : undefined })
  // What React does itself when it is not given this
  if (log !== false) console.error(error)
}

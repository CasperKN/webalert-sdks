import { ErrorBoundary } from '@webalert/browser/react'
import type { ReactNode } from 'react'

export default function Layout({ children }: { children: ReactNode }) {
  return <html><body><ErrorBoundary fallback={<p>Something went wrong.</p>}>{children}</ErrorBoundary></body></html>
}

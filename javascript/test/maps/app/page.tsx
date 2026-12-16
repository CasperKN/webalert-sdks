'use client'

import { useEffect } from 'react'

export default function Page() {
  useEffect(() => {
    (globalThis as any).ADDRESS = process.env.NEXT_PUBLIC_ADDRESS
    import('../src/main')
  }, [])
  return <p>Shop</p>
}

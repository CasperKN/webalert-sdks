// Runs on the Edge runtime, so instrumentation.ts is built for it too
import { NextResponse } from 'next/server'

export const middleware = () => NextResponse.next()
export const config = { matcher: '/nowhere' }

import * as webalert from '@webalert/node'

export async function POST() {
  webalert.setUser('u1')
  return Response.json({ id: webalert.capture(new Error('one the route caught')) ?? null })
}

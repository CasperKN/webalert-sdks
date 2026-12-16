import * as webalert from '@webalert/browser'
import { Cart } from './cart'

webalert.init((globalThis as any).ADDRESS, { release: '1.4.2' })

function pay(): void {
  const cart = new Cart()
  cart.add('blue-mug', 2)
  cart.total({})
}

setTimeout(pay)
setTimeout(() => import('./late').then(({ openReceipt }) => openReceipt('17')), 50)

// While the file is still being run
const said = document.querySelector('#not-there') as HTMLElement
said.textContent = 'started'

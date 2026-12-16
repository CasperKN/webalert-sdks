interface Line { sku: string; amount: number }

export class Cart {
  private lines: Line[] = []

  add(sku: string, amount: number): void {
    this.lines.push({ sku, amount })
  }

  total(prices: Record<string, { cents: number }>): number {
    return this.lines.reduce((sum, line) => sum + line.amount * prices[line.sku].cents, 0)
  }
}

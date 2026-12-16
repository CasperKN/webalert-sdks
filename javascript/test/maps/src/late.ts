export const openReceipt = async (id: string): Promise<never> => {
  await Promise.resolve()
  throw new RangeError(`no receipt ${id}`)
}

export function calculateTotal(price, quantity) {
  const subtotal = price * quantity
  let total = subtotal

  if (subtotal > 100) {
    total = subtotal * 0.9
  }

  if (subtotal <= 50) {
    total = total + 5
  }

  return total
}

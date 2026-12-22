import { datesBetween } from './day.js'
import { orderDays, ordersOnDay } from './orders.js'

export function dailyTotals(orders) {
  if (!Array.isArray(orders)) throw new TypeError('orders must be an array')
  if (orders.length === 0) return []

  const days = orderDays(orders)
  return datesBetween(days[0], days.at(-1))
    .map((date) => {
      const matching = ordersOnDay(orders, date)
      return {
        date,
        count: matching.length,
        totalCents: matching.reduce((total, order) => total + order.amountCents, 0),
      }
    })
    .filter((row) => row.count > 0)
}

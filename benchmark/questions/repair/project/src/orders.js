import { utcDate, dayRange } from './day.js'

export function orderDays(orders) {
  return [...new Set(orders.map((order) => utcDate(Date.parse(order.placedAt))))].sort((a, b) =>
    a.localeCompare(b),
  )
}

export function ordersOnDay(orders, date) {
  const { start, end } = dayRange(date)
  return orders.filter((order) => {
    const time = Date.parse(order.placedAt)
    return time >= start && time <= end
  })
}

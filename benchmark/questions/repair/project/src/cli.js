import fs from 'node:fs'

import { dailyTotals } from './report.js'

const file = process.argv[2]
if (!file) {
  console.error('usage: node src/cli.js <orders.json>')
  process.exit(1)
}

const orders = JSON.parse(fs.readFileSync(file, 'utf8'))
for (const row of dailyTotals(orders)) {
  console.log(`${row.date}: ${row.count} orders, ${row.totalCents} cents`)
}

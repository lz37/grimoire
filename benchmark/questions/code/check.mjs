import { calculateTotal } from './price.mjs'

const inputs = [
  [12.5, 3],
  [50, 1],
  [10.01, 5],
  [25, 4],
  [33.33, 4],
  [3.333, 7],
]

// Expected results stay outside the submission process.
console.log(JSON.stringify(inputs.map(([price, quantity]) => calculateTotal(price, quantity))))

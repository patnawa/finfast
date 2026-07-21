import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

test('PIPE promotion sheets produce a complete, uniquely keyed catalog', async () => {
  const pipeProducts = JSON.parse(await fs.readFile(new URL('../src/data/pipe-catalog.json', import.meta.url), 'utf8'))
  const catalog = JSON.parse(await fs.readFile(new URL('../src/data/catalog.json', import.meta.url), 'utf8'))

  assert.equal(pipeProducts.length, 703)
  assert.equal(pipeProducts.filter(product => product.price === null).length, 6)
  assert.equal(new Set(pipeProducts.map(product => product.sku)).size, pipeProducts.length)
  assert.equal(new Set(pipeProducts.map(product => product.sourcePage)).size, 20)
  assert.equal(catalog.length, 2064)

  for (const product of pipeProducts) {
    assert.match(product.sku, /^PIPE-\d{2}-\d{2}-\d{3}$/)
    assert.ok(product.name)
    assert.ok(product.unit)
    assert.ok(product.sourceDocument.startsWith('PIPE/'))
    assert.ok(product.price === null || (Number.isFinite(product.price) && product.price >= 0))
    await fs.access(new URL(`../public${product.image}`, import.meta.url))
  }
})

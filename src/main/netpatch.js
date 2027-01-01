import os from 'node:os'

/** IPv4-адрес первого подходящего интерфейса: 'eth' (проводной) или 'wifi' */
export function interfaceAddress (kind) {
  const rules = { eth: /^(eth|en\d|enp|eno|ethernet)/i, wifi: /(wi-?fi|wlan|wlp|wl\d|wireless|беспровод)/i }
  const re = rules[kind]
  if (!re) return null
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (!re.test(name)) continue
    const v4 = (list || []).find(a => a.family === 'IPv4' && !a.internal)
    if (v4) return v4.address
  }
  return null
}

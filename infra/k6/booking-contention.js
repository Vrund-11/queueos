import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:4000';

export const options = {
  vus: 10,
  iterations: 10,
  thresholds: {
    http_req_duration: ['p(95)<500'],
    checks: ['rate==1'],
  },
};

export function setup() {
  const branchesRes = http.get(`${BASE_URL}/api/v1/public/branches`);
  const branches = branchesRes.json();
  const branch = Array.isArray(branches) ? branches[0] : branches?.branches?.[0];
  check(branchesRes, { 'branches loaded': () => Boolean(branch?.id) });
  if (!branch?.id) return {};

  const servicesRes = http.get(`${BASE_URL}/api/v1/public/branches/${branch.id}/services`);
  const services = servicesRes.json();
  const service = Array.isArray(services) ? services[0] : services?.services?.[0];
  check(servicesRes, { 'services loaded': () => Boolean(service?.id) });
  if (!service?.id) return {};

  // Pick a weekday ~7 days ahead to locate an open bookable slot
  const target = new Date(Date.now() + 7 * 86_400_000);
  while (target.getUTCDay() === 0 || target.getUTCDay() === 6) {
    target.setUTCDate(target.getUTCDate() + 1);
  }
  const dateStr = target.toISOString().slice(0, 10);
  const availRes = http.get(
    `${BASE_URL}/api/v1/public/availability?branchId=${branch.id}&serviceId=${service.id}&date=${dateStr}`,
  );
  const rawAvail = availRes.json();
  const slots = Array.isArray(rawAvail) ? rawAvail : rawAvail?.slots || [];
  const bookable = slots.find((s) => s.remaining > 0) || slots[0];
  check(availRes, { 'bookable slot found': () => Boolean(bookable?.slotStartUtc) });
  if (!bookable?.slotStartUtc) return {};

  return {
    branchId: branch.id,
    serviceId: service.id,
    dateStr,
    slotStartUtc: bookable.slotStartUtc,
  };
}

export default function (data) {
  if (!data.branchId || !data.serviceId || !data.slotStartUtc) {
    check(null, { 'setup data present': () => false });
    return;
  }
  const res = http.post(
    `${BASE_URL}/api/v1/appointments`,
    JSON.stringify({
      branchId: data.branchId,
      serviceId: data.serviceId,
      slotStartUtc: data.slotStartUtc,
      customer: {
        name: `k6 Contender ${__VU}`,
        phoneOrEmail: `k6-vu${__VU}@queueos.example`,
        accessibilityFlags: {},
      },
    }),
    {
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:5173',
        'Idempotency-Key': `k6-book-${__VU}-${Date.now()}`,
      },
    },
  );
  check(res, {
    'expected 201 or 409/429 (zero 5xx)': (r) =>
      r.status === 201 || r.status === 409 || r.status === 429,
  });
}

export function teardown(data) {
  if (!data.branchId || !data.serviceId || !data.dateStr || !data.slotStartUtc) return;
  const availRes = http.get(
    `${BASE_URL}/api/v1/public/availability?branchId=${data.branchId}&serviceId=${data.serviceId}&date=${data.dateStr}`,
  );
  const rawAvail = availRes.json();
  const slots = Array.isArray(rawAvail) ? rawAvail : rawAvail?.slots || [];
  const slot = slots.find((s) => s.slotStartUtc === data.slotStartUtc);
  check(availRes, {
    'slot never overbooked (remaining >= 0)': () => Boolean(slot) && slot.remaining >= 0,
  });
}

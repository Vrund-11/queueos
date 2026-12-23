import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:4000';

export const options = {
  vus: Number(__ENV.VUS || 5),
  duration: __ENV.DURATION || '10s',
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<500'],
  },
};

export function setup() {
  const res = http.get(`${BASE_URL}/api/v1/public/branches`);
  check(res, { 'public branches 200': (r) => r.status === 200 });
  const branchId = res.json('branches.0.id') || res.json('0.id') || '';
  return { branchId };
}

export default function (data) {
  const h = http.get(`${BASE_URL}/api/v1/health`);
  check(h, { 'health 200': (r) => r.status === 200 });

  if (data.branchId) {
    const d = http.get(`${BASE_URL}/api/v1/public/branches/${data.branchId}/display`);
    check(d, { 'display 200': (r) => r.status === 200 });

    const s = http.get(`${BASE_URL}/api/v1/public/branches/${data.branchId}/services`);
    check(s, { 'services 200': (r) => r.status === 200 });
  }

  sleep(0.2);
}

import { useMutation, useQuery } from '@tanstack/react-query';
import { CalendarClock, CheckCircle2, XCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AppShell, ErrorAlert, SkeletonCard } from '../components/ui.js';
import { queueApi, type AvailabilitySlot } from '../lib/api.js';
import { formatSlotTime, todayIsoDate } from '../lib/format.js';
import { createIdempotencyKey } from '../lib/idempotency.js';

export default function ManageAppointmentPage() {
  const { manageToken } = useParams<{ manageToken: string }>();
  const navigate = useNavigate();
  const [branchId, setBranchId] = useState('');
  const [serviceId, setServiceId] = useState('');
  const [date, setDate] = useState(() => todayIsoDate());
  const [selectedSlot, setSelectedSlot] = useState<AvailabilitySlot | null>(null);
  const [reason, setReason] = useState('');
  const [resultMessage, setResultMessage] = useState<string | null>(null);
  const dateTouchedRef = useRef(false);

  const cancelKeyRef = useRef(createIdempotencyKey('cn'));
  const rescheduleKeyRef = useRef(createIdempotencyKey('rs'));

  const branchesQuery = useQuery({
    queryKey: ['public-branches'],
    queryFn: () => queueApi.listPublicBranches(),
  });

  const activeBranchId = branchId || branchesQuery.data?.[0]?.id || '';
  const activeBranch = branchesQuery.data?.find((b) => b.id === activeBranchId) ?? null;

  useEffect(() => {
    if (activeBranch && !dateTouchedRef.current) {
      setDate(todayIsoDate(activeBranch.timezone));
    }
  }, [activeBranch]);

  const servicesQuery = useQuery({
    queryKey: ['public-services', activeBranchId],
    queryFn: () => queueApi.listPublicServices(activeBranchId),
    enabled: Boolean(activeBranchId),
  });

  const activeServiceId = serviceId || servicesQuery.data?.[0]?.id || '';

  const availabilityQuery = useQuery({
    queryKey: ['public-availability', activeBranchId, activeServiceId, date],
    queryFn: () => queueApi.getAvailability(activeBranchId, activeServiceId, date),
    enabled: Boolean(activeBranchId && activeServiceId && date),
  });

  const cancelMutation = useMutation({
    mutationFn: () =>
      queueApi.cancelPublicAppointment(manageToken ?? '', reason.trim(), cancelKeyRef.current),
    onSuccess: () => {
      setResultMessage('Your appointment has been cancelled and the slot released.');
      cancelKeyRef.current = createIdempotencyKey('cn');
    },
  });

  const rescheduleMutation = useMutation({
    mutationFn: () => {
      if (!selectedSlot) throw new Error('Select a replacement slot.');
      return queueApi.reschedulePublicAppointment(
        manageToken ?? '',
        selectedSlot.slotStartUtc,
        reason.trim(),
        rescheduleKeyRef.current,
      );
    },
    onSuccess: (res) => {
      setResultMessage('Appointment rescheduled atomically to the new time slot.');
      rescheduleKeyRef.current = createIdempotencyKey('rs');
      const nextUrl = typeof res?.manageUrl === 'string' ? res.manageUrl : null;
      const nextToken = nextUrl?.split('/manage/').pop();
      if (nextToken) {
        navigate(`/manage/${encodeURIComponent(nextToken)}`, { replace: true });
      }
    },
  });

  if (!manageToken) {
    return (
      <AppShell title="Manage Appointment">
        <ErrorAlert error={new Error('Missing appointment manage token in URL.')} />
      </AppShell>
    );
  }

  return (
    <AppShell
      title="Manage Appointment"
      subtitle="Cancel or reschedule your reservation before branch cutoff."
    >
      {resultMessage && (
        <div className="mb-6 flex items-center justify-between gap-4 rounded-xl border border-[#059669]/40 bg-[#ECFDF5] p-4 text-sm text-[#064E3B]">
          <div className="flex items-center gap-2 font-semibold">
            <CheckCircle2 className="h-5 w-5 text-[#059669]" aria-hidden="true" />
            <span>{resultMessage}</span>
          </div>
          <Link to="/book" className="font-semibold text-[#0369A1] underline">
            Book another slot
          </Link>
        </div>
      )}

      {(cancelMutation.isError || rescheduleMutation.isError) && (
        <ErrorAlert
          error={cancelMutation.error ?? rescheduleMutation.error}
          className="mb-6"
        />
      )}

      <div className="grid gap-6 lg:grid-cols-12">
        <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-7">
          <div className="flex items-center gap-2">
            <CalendarClock className="h-5 w-5 text-[#0369A1]" aria-hidden="true" />
            <h2 className="font-heading text-lg font-bold text-[#0F172A]">
              Reschedule to New Slot
            </h2>
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            <select
              aria-label="Branch"
              value={activeBranchId}
              onChange={(e) => {
                setBranchId(e.target.value);
                setSelectedSlot(null);
                rescheduleKeyRef.current = createIdempotencyKey('rs');
              }}
              className="min-h-11 rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm"
            >
              {(branchesQuery.data ?? []).map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>

            <select
              aria-label="Service"
              value={activeServiceId}
              onChange={(e) => {
                setServiceId(e.target.value);
                setSelectedSlot(null);
                rescheduleKeyRef.current = createIdempotencyKey('rs');
              }}
              className="min-h-11 rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm"
            >
              {(servicesQuery.data ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>

            <input
              aria-label="New date"
              type="date"
              value={date}
              onChange={(e) => {
                dateTouchedRef.current = true;
                setDate(e.target.value);
                setSelectedSlot(null);
                rescheduleKeyRef.current = createIdempotencyKey('rs');
              }}
              className="min-h-11 rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 font-heading text-sm tabular-nums"
            />
          </div>

          <div className="mt-4">
            {availabilityQuery.isLoading ? (
              <SkeletonCard lines={2} />
            ) : (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {(availabilityQuery.data ?? []).map((slot) => {
                  const fmt = formatSlotTime(slot.slotStartLocal, slot.utcOffset, slot.dstAdjusted);
                  const active = selectedSlot?.slotStartUtc === slot.slotStartUtc;
                  const disabled = !slot.available || slot.remaining <= 0;
                  return (
                    <button
                      key={slot.slotStartUtc}
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        setSelectedSlot(slot);
                        rescheduleKeyRef.current = createIdempotencyKey('rs');
                      }}
                      className={`min-h-14 rounded-lg border p-2.5 text-left text-xs ${
                        disabled
                          ? 'cursor-not-allowed border-[#E2E8F0] bg-[#F1F5F9] opacity-60'
                          : active
                            ? 'border-2 border-[#059669] bg-[#ECFDF5]'
                            : 'border-[#E0F0F8] bg-white hover:border-[#0284C7]'
                      }`}
                    >
                      <div className="font-heading font-bold tabular-nums">{fmt.timeLabel}</div>
                      <div className="text-[11px] text-[#475569]">
                        {disabled ? 'Full' : `${slot.remaining} left · ${fmt.offsetLabel}`}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="mt-4">
            <label htmlFor="manage-reason" className="block text-xs font-semibold text-[#475569]">
              Reason (optional)
            </label>
            <input
              id="manage-reason"
              type="text"
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                cancelKeyRef.current = createIdempotencyKey('cn');
                rescheduleKeyRef.current = createIdempotencyKey('rs');
              }}
              placeholder="Schedule conflict"
              className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 text-sm"
            />
          </div>

          <button
            type="button"
            disabled={!selectedSlot || rescheduleMutation.isPending}
            onClick={() => rescheduleMutation.mutate()}
            className="mt-4 inline-flex min-h-11 items-center rounded-lg bg-[#059669] px-5 py-2 text-sm font-semibold text-black hover:opacity-90 disabled:opacity-50"
          >
            {rescheduleMutation.isPending ? 'Rescheduling...' : 'Confirm Reschedule'}
          </button>
        </section>

        <section className="rounded-xl border border-[#DC2626]/30 bg-white p-6 lg:col-span-5">
          <div className="flex items-center gap-2 text-[#991B1B]">
            <XCircle className="h-5 w-5" aria-hidden="true" />
            <h2 className="font-heading text-lg font-bold text-[#0F172A]">Cancel Reservation</h2>
          </div>
          <p className="mt-2 text-sm text-[#475569]">
            Cancelling immediately frees your time slot for other visitors. Cutoff policies enforced
            by branch rules apply.
          </p>
          <button
            type="button"
            disabled={cancelMutation.isPending}
            onClick={() => cancelMutation.mutate()}
            className="mt-5 inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-[#DC2626] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50"
          >
            {cancelMutation.isPending ? 'Cancelling...' : 'Cancel Appointment'}
          </button>
        </section>
      </div>
    </AppShell>
  );
}

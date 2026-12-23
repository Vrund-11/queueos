import { useMutation, useQuery } from '@tanstack/react-query';
import { cn } from '@queueos/ui';
import { Calendar, Check, CheckCircle2, Clock, Copy, ExternalLink, MapPin } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AppShell, EmptyState, ErrorAlert, SkeletonCard } from '../components/ui.js';
import {
  queueApi,
  type AvailabilitySlot,
  type CreateAppointmentResponse,
} from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatSlotTime, todayIsoDate } from '../lib/format.js';
import { createIdempotencyKey } from '../lib/idempotency.js';

export default function BookPage() {
  const { branchId: routeBranchId } = useParams<{ branchId?: string }>();
  const navigate = useNavigate();
  const { activeMembership } = useAuth();

  const [selectedBranchId, setSelectedBranchId] = useState<string>(routeBranchId ?? '');
  const [selectedServiceId, setSelectedServiceId] = useState<string>('');
  const [selectedDate, setSelectedDate] = useState<string>(() => todayIsoDate());
  const [selectedSlot, setSelectedSlot] = useState<AvailabilitySlot | null>(null);

  const [customerName, setCustomerName] = useState('');
  const [phoneOrEmail, setPhoneOrEmail] = useState('');
  const [elderlyPriority, setElderlyPriority] = useState(false);
  const [confirmation, setConfirmation] = useState<CreateAppointmentResponse | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const idempotencyKeyRef = useRef<string>(createIdempotencyKey('bk'));
  const dateTouchedRef = useRef(false);

  useEffect(() => {
    if (routeBranchId) {
      setSelectedBranchId(routeBranchId);
    }
  }, [routeBranchId]);

  const branchesQuery = useQuery({
    queryKey: ['public-branches'],
    queryFn: () => queueApi.listPublicBranches(),
  });

  useEffect(() => {
    if (!selectedBranchId && branchesQuery.data && branchesQuery.data.length > 0) {
      setSelectedBranchId(branchesQuery.data[0]!.id);
    }
  }, [branchesQuery.data, selectedBranchId]);

  const selectedBranch = useMemo(
    () => branchesQuery.data?.find((b) => b.id === selectedBranchId) ?? null,
    [branchesQuery.data, selectedBranchId],
  );

  useEffect(() => {
    if (selectedBranch && !dateTouchedRef.current) {
      setSelectedDate(todayIsoDate(selectedBranch.timezone));
    }
  }, [selectedBranch]);

  const servicesQuery = useQuery({
    queryKey: ['public-services', selectedBranchId],
    queryFn: () => queueApi.listPublicServices(selectedBranchId),
    enabled: Boolean(selectedBranchId),
  });

  useEffect(() => {
    if (servicesQuery.data && servicesQuery.data.length > 0) {
      const stillValid = servicesQuery.data.some((s) => s.id === selectedServiceId);
      if (!stillValid) {
        setSelectedServiceId(servicesQuery.data[0]!.id);
      }
    } else {
      setSelectedServiceId('');
    }
    setSelectedSlot(null);
  }, [servicesQuery.data, selectedServiceId]);

  const availabilityQuery = useQuery({
    queryKey: ['public-availability', selectedBranchId, selectedServiceId, selectedDate],
    queryFn: () => queueApi.getAvailability(selectedBranchId, selectedServiceId, selectedDate),
    enabled: Boolean(selectedBranchId && selectedServiceId && selectedDate),
  });

  const bookMutation = useMutation({
    mutationFn: () => {
      if (!selectedBranchId || !selectedServiceId || !selectedSlot) {
        throw new Error('Select branch, service, and time slot.');
      }
      const isCrossOrg =
        Boolean(selectedBranch?.organisationId) &&
        Boolean(activeMembership?.organisationId) &&
        selectedBranch?.organisationId !== activeMembership?.organisationId;
      return queueApi.createAppointment(
        {
          branchId: selectedBranchId,
          serviceId: selectedServiceId,
          slotStartUtc: selectedSlot.slotStartUtc,
          customer: {
            name: customerName.trim(),
            phoneOrEmail: phoneOrEmail.trim() || undefined,
            accessibilityFlags: { elderly: elderlyPriority },
          },
        },
        idempotencyKeyRef.current,
        isCrossOrg,
      );
    },
    onSuccess: (res) => {
      setConfirmation(res);
      idempotencyKeyRef.current = createIdempotencyKey('bk');
    },
  });

  const resetIdempotency = () => {
    idempotencyKeyRef.current = createIdempotencyKey('bk');
  };

  const manageToken = confirmation?.manageUrl.split('/manage/').pop() ?? null;

  const copyManageLink = async () => {
    if (!confirmation || typeof navigator === 'undefined' || !navigator.clipboard) return;
    await navigator.clipboard.writeText(confirmation.manageUrl);
    setCopiedUrl(true);
    window.setTimeout(() => setCopiedUrl(false), 2000);
  };

  return (
    <AppShell
      title="Book an Appointment"
      subtitle="DST-aware local time slots with live remaining capacity and instant manage link."
    >
      {confirmation ? (
        <section className="mx-auto max-w-2xl rounded-2xl border border-[#059669]/40 bg-white p-6 shadow-md sm:p-8">
          <div className="flex items-center gap-3 text-[#065F46]">
            <CheckCircle2 className="h-7 w-7 text-[#059669]" aria-hidden="true" />
            <div>
              <h2 className="font-heading text-xl font-bold text-[#0F172A]">
                Appointment Confirmed
              </h2>
              <p className="text-sm text-[#475569]">
                Save your confirmation code and private manage link below.
              </p>
            </div>
          </div>

          <dl className="mt-6 grid gap-4 rounded-xl border border-[#E0F0F8] bg-[#EFF7FB] p-4 sm:grid-cols-2">
            <div>
              <dt className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                Confirmation Code
              </dt>
              <dd className="mt-1 font-heading text-2xl font-bold tabular-nums text-[#0F172A]">
                {confirmation.confirmationCode}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                Branch Timezone &amp; Offset
              </dt>
              <dd className="mt-1 font-heading text-sm font-semibold text-[#0F172A]">
                {confirmation.branchTimezone} (UTC{confirmation.slotUtcOffset})
              </dd>
            </div>
            <div>
              <dt className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                Business Date
              </dt>
              <dd className="mt-1 font-heading text-sm tabular-nums text-[#0F172A]">
                {confirmation.businessDate}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                Status
              </dt>
              <dd className="mt-1 font-heading text-sm font-semibold uppercase text-[#065F46]">
                {confirmation.status}
              </dd>
            </div>
          </dl>

          <div className="mt-5 rounded-xl border border-[#E0F0F8] bg-[#F8FAFC] p-4">
            <div className="text-xs font-semibold text-[#475569]">Self-Service Manage Link</div>
            <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
              <code className="flex-1 truncate rounded-lg border border-[#E0F0F8] bg-white px-3 py-2 font-heading text-xs text-[#0F172A]">
                {confirmation.manageUrl}
              </code>
              <button
                type="button"
                onClick={() => void copyManageLink()}
                className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-lg border border-[#0284C7] bg-white px-3.5 py-2 text-xs font-semibold text-[#0F172A] hover:bg-[#EFF7FB]"
              >
                {copiedUrl ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[#059669]" aria-hidden="true" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Copy Link</span>
                  </>
                )}
              </button>
              {manageToken && (
                <Link
                  to={`/manage/${encodeURIComponent(manageToken)}`}
                  className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-lg bg-[#0F172A] px-3.5 py-2 text-xs font-semibold text-white hover:opacity-90"
                >
                  <span>Manage Booking</span>
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                </Link>
              )}
            </div>
          </div>

          <div className="mt-6 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => {
                setConfirmation(null);
                setSelectedSlot(null);
              }}
              className="inline-flex min-h-11 items-center rounded-lg bg-[#059669] px-5 py-2 text-sm font-semibold text-black hover:opacity-90"
            >
              Book Another Appointment
            </button>
            <Link
              to="/"
              className="inline-flex min-h-11 items-center rounded-lg border border-[#E0F0F8] bg-white px-5 py-2 text-sm font-semibold text-[#0F172A] hover:bg-[#EFF7FB]"
            >
              Back to Home
            </Link>
          </div>
        </section>
      ) : (
        <div className="grid gap-6 lg:grid-cols-12">
          {/* Step 1 & 2: Branch, Service, Date & Slots */}
          <div className="space-y-6 lg:col-span-7">
            <section className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs">
              <h2 className="font-heading text-base font-bold text-[#0F172A]">
                1. Branch &amp; Service
              </h2>

              {branchesQuery.isLoading ? (
                <div className="mt-4">
                  <SkeletonCard lines={2} />
                </div>
              ) : branchesQuery.isError ? (
                <ErrorAlert
                  error={branchesQuery.error}
                  onRetry={() => void branchesQuery.refetch()}
                  className="mt-4"
                />
              ) : (
                <div className="mt-4 grid gap-4 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="book-branch"
                      className="block text-xs font-semibold uppercase tracking-wide text-[#475569]"
                    >
                      Branch
                    </label>
                    <select
                      id="book-branch"
                      value={selectedBranchId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setSelectedBranchId(nextId);
                        resetIdempotency();
                        if (nextId) navigate(`/book/${nextId}`, { replace: true });
                      }}
                      className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A]"
                    >
                      {(branchesQuery.data ?? []).map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name} ({b.timezone})
                        </option>
                      ))}
                    </select>
                    {selectedBranch?.address && (
                      <p className="mt-1.5 flex items-center gap-1 text-xs text-[#475569]">
                        <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{selectedBranch.address}</span>
                      </p>
                    )}
                  </div>

                  <div>
                    <label
                      htmlFor="book-service"
                      className="block text-xs font-semibold uppercase tracking-wide text-[#475569]"
                    >
                      Service
                    </label>
                    <select
                      id="book-service"
                      value={selectedServiceId}
                      onChange={(e) => {
                        setSelectedServiceId(e.target.value);
                        setSelectedSlot(null);
                        resetIdempotency();
                      }}
                      disabled={servicesQuery.isLoading || !servicesQuery.data?.length}
                      className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A]"
                    >
                      {(servicesQuery.data ?? []).map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.slotDurationMinutes} min)
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}
            </section>

            <section className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-heading text-base font-bold text-[#0F172A]">
                    2. Date &amp; Available Slots
                  </h2>
                  {selectedBranch && (
                    <p className="mt-0.5 flex items-center gap-1.5 text-xs text-[#475569]">
                      <Clock className="h-3.5 w-3.5 text-[#0369A1]" aria-hidden="true" />
                      <span>All times in {selectedBranch.timezone}</span>
                    </p>
                  )}
                </div>

                <div>
                  <label htmlFor="book-date" className="sr-only">
                    Appointment date
                  </label>
                  <input
                    id="book-date"
                    type="date"
                    min={todayIsoDate(selectedBranch?.timezone)}
                    value={selectedDate}
                    onChange={(e) => {
                      dateTouchedRef.current = true;
                      setSelectedDate(e.target.value);
                      setSelectedSlot(null);
                      resetIdempotency();
                    }}
                    className="min-h-11 rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 font-heading text-sm tabular-nums text-[#0F172A]"
                  />
                </div>
              </div>

              <div className="mt-4">
                {availabilityQuery.isLoading ? (
                  <SkeletonCard lines={3} />
                ) : availabilityQuery.isError ? (
                  <ErrorAlert
                    error={availabilityQuery.error}
                    onRetry={() => void availabilityQuery.refetch()}
                  />
                ) : !availabilityQuery.data || availabilityQuery.data.length === 0 ? (
                  <EmptyState
                    icon={Calendar}
                    title="No open slots for this date"
                    description="The branch may be closed, on holiday, or all slots have passed. Choose another date."
                  />
                ) : (
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4">
                    {availabilityQuery.data.map((slot) => {
                      const fmt = formatSlotTime(
                        slot.slotStartLocal,
                        slot.utcOffset,
                        slot.dstAdjusted,
                      );
                      const isSelected = selectedSlot?.slotStartUtc === slot.slotStartUtc;
                      const isFull = !slot.available || slot.remaining <= 0;

                      return (
                        <button
                          key={slot.slotStartUtc}
                          type="button"
                          disabled={isFull}
                          aria-pressed={isSelected}
                          onClick={() => {
                            setSelectedSlot(slot);
                            resetIdempotency();
                          }}
                          className={cn(
                            'flex min-h-16 flex-col items-start justify-between rounded-xl border p-3 text-left transition-all duration-150',
                            isFull
                              ? 'cursor-not-allowed border-[#E2E8F0] bg-[#F1F5F9] text-[#475569]'
                              : isSelected
                                ? 'border-2 border-[#059669] bg-[#ECFDF5] text-[#0F172A] shadow-xs'
                                : 'border-[#E0F0F8] bg-white text-[#0F172A] hover:border-[#0284C7] hover:bg-[#F0F9FF]',
                          )}
                        >
                          <div className="flex w-full items-center justify-between gap-1">
                            <span className="font-heading text-sm font-bold tabular-nums">
                              {fmt.timeLabel}
                            </span>
                            <span className="rounded bg-[#EFF7FB] px-1.5 py-0.5 font-heading text-[10px] font-medium text-[#475569]">
                              {fmt.offsetLabel}
                            </span>
                          </div>
                          <div className="mt-1.5 flex w-full items-center justify-between text-[11px]">
                            <span
                              className={cn(
                                'font-semibold tabular-nums',
                                isFull ? 'text-[#64748B]' : 'text-[#065F46]',
                              )}
                            >
                              {isFull ? 'Full' : `${slot.remaining} left`}
                            </span>
                            {fmt.dstLabel && (
                              <span className="rounded bg-[#FEF3C7] px-1 py-0.5 font-semibold text-[#78350F]">
                                {fmt.dstLabel}
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>
          </div>

          {/* Step 3: Visitor Details & Confirm */}
          <div className="lg:col-span-5">
            <section className="sticky top-24 rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs sm:p-6">
              <h2 className="font-heading text-base font-bold text-[#0F172A]">
                3. Visitor Details
              </h2>

              {bookMutation.isError && (
                <ErrorAlert
                  error={bookMutation.error}
                  onRetry={() => {
                    void availabilityQuery.refetch();
                  }}
                  className="mt-4"
                />
              )}

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  bookMutation.mutate();
                }}
                className="mt-4 space-y-4"
              >
                <div className="rounded-xl border border-[#E0F0F8] bg-[#EFF7FB] p-3.5 text-xs">
                  <div className="font-semibold text-[#475569]">Selected Slot</div>
                  {selectedSlot ? (
                    <div className="mt-1 font-heading text-sm font-bold tabular-nums text-[#0F172A]">
                      {selectedDate} ·{' '}
                      {formatSlotTime(selectedSlot.slotStartLocal, selectedSlot.utcOffset).timeLabel}{' '}
                      (UTC{selectedSlot.utcOffset})
                    </div>
                  ) : (
                    <div className="mt-1 text-[#475569]">Choose an available slot on the left.</div>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="book-name"
                    className="block text-sm font-semibold text-[#0F172A]"
                  >
                    Full name
                  </label>
                  <input
                    id="book-name"
                    type="text"
                    required
                    value={customerName}
                    onChange={(e) => {
                      setCustomerName(e.target.value);
                      resetIdempotency();
                    }}
                    placeholder="Asha Demo"
                    className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 text-sm text-[#0F172A]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="book-contact"
                    className="block text-sm font-semibold text-[#0F172A]"
                  >
                    Email or phone (optional, for reminders)
                  </label>
                  <input
                    id="book-contact"
                    type="text"
                    value={phoneOrEmail}
                    onChange={(e) => {
                      setPhoneOrEmail(e.target.value);
                      resetIdempotency();
                    }}
                    placeholder="asha.demo@example.test"
                    className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 text-sm text-[#0F172A]"
                  />
                </div>

                <label className="flex min-h-11 items-center gap-3 rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] px-3.5 py-2 text-sm">
                  <input
                    type="checkbox"
                    checked={elderlyPriority}
                    onChange={(e) => {
                      setElderlyPriority(e.target.checked);
                      resetIdempotency();
                    }}
                    className="h-4 w-4 accent-[#0284C7]"
                  />
                  <span className="font-medium text-[#0F172A]">
                    Accessibility / elderly priority assistance
                  </span>
                </label>

                <button
                  type="submit"
                  disabled={!selectedSlot || !customerName.trim() || bookMutation.isPending}
                  className="inline-flex min-h-12 w-full items-center justify-center rounded-lg bg-[#059669] px-5 py-2.5 text-sm font-semibold text-black transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {bookMutation.isPending ? 'Confirming slot...' : 'Confirm Appointment'}
                </button>
              </form>
            </section>
          </div>
        </div>
      )}
    </AppShell>
  );
}

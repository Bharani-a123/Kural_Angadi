import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowLeft,
  ArrowRight,
  Banknote,
  CheckCircle2,
  ClipboardList,
  Package,
  Radio,
  Smartphone,
  Sparkles,
  Store,
} from "lucide-react";

const COLUMNS = [
  {
    status: "New",
    title: "New",
    Icon: Sparkles,
    headerBg: "bg-[#FFF7D6] border-[#F2B705]/50 text-gray-900",
    countBg: "bg-[#F2B705] text-gray-900",
    nextStatus: "Packing",
    nextLabel: "Start Packing",
    btnClass: "bg-[#F2B705] hover:bg-[#dca504] text-gray-900",
  },
  {
    status: "Packing",
    title: "Packing",
    Icon: Package,
    headerBg: "bg-[#EAF4EF] border-[#1F6F50]/25 text-[#1F6F50]",
    countBg: "bg-[#1F6F50] text-white",
    nextStatus: "Ready",
    nextLabel: "Mark Ready",
    btnClass: "bg-[#1F6F50] hover:bg-[#18583F] text-white",
  },
  {
    status: "Ready",
    title: "Ready",
    Icon: CheckCircle2,
    headerBg: "bg-green-50 border-green-200 text-green-900",
    countBg: "bg-green-600 text-white",
    nextStatus: null,
    nextLabel: null,
    btnClass: "",
  },
];

const formatINR = (amount) =>
  `₹${Number(amount || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

function formatTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString("en-IN", {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function playSoftChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    [523.25, 659.25].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + i * 0.11);
      gain.gain.setValueAtTime(0.06, now + i * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.11 + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.11);
      osc.stop(now + i * 0.11 + 0.26);
    });
    setTimeout(() => ctx.close().catch(() => {}), 700);
  } catch {
    // ignore if browser blocks autoplay audio
  }
}

const STYLE_ID = "voicefirst-shopkeeper-anims";
if (typeof document !== "undefined" && !document.getElementById(STYLE_ID)) {
  const s = document.createElement("style");
  s.id = STYLE_ID;
  s.textContent = `
    @keyframes vf-card-in {
      from { opacity:0; transform:translateY(-10px) scale(0.98); }
      to   { opacity:1; transform:translateY(0) scale(1); }
    }
    .vf-card-in { animation: vf-card-in .35s ease-out; }
  `;
  document.head.appendChild(s);
}

export default function Shopkeeper() {
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [sseConnected, setSseConnected] = useState(false);
  const [highlightedIds, setHighlightedIds] = useState(() => new Set());
  const [updatingId, setUpdatingId] = useState(null);
  const timersRef = useRef({});

  const flashHighlight = (orderId) => {
    setHighlightedIds((prev) => {
      const next = new Set(prev);
      next.add(orderId);
      return next;
    });
    if (timersRef.current[orderId]) {
      clearTimeout(timersRef.current[orderId]);
    }
    timersRef.current[orderId] = setTimeout(() => {
      setHighlightedIds((prev) => {
        const next = new Set(prev);
        next.delete(orderId);
        return next;
      });
      delete timersRef.current[orderId];
    }, 5000);
  };

  useEffect(() => {
    fetch("/api/orders")
      .then((r) => {
        if (!r.ok) throw new Error(`Failed to load orders (${r.status})`);
        return r.json();
      })
      .then((data) => {
        setOrders(data);
        setLoading(false);
      })
      .catch((err) => {
        setError(err.message || "Could not load orders.");
        setLoading(false);
      });

    const es = new EventSource("/api/orders/stream");

    es.onopen = () => setSseConnected(true);
    es.onerror = () => setSseConnected(false);

    es.addEventListener("order_created", (event) => {
      try {
        const newOrder = JSON.parse(event.data);
        setOrders((prev) => {
          if (prev.some((o) => o.id === newOrder.id)) return prev;
          return [newOrder, ...prev];
        });
        flashHighlight(newOrder.id);
        playSoftChime();
      } catch {
        // ignore malformed event
      }
    });

    es.addEventListener("order_updated", (event) => {
      try {
        const updated = JSON.parse(event.data);
        setOrders((prev) =>
          prev.map((o) => (o.id === updated.id ? updated : o)),
        );
      } catch {
        // ignore malformed event
      }
    });

    return () => {
      es.close();
      Object.values(timersRef.current).forEach(clearTimeout);
    };
  }, []);

  const handleStatusChange = async (orderId, nextStatus) => {
    setUpdatingId(orderId);
    setError("");
    try {
      const resp = await fetch(`/api/orders/${orderId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: nextStatus }),
      });
      if (!resp.ok) {
        const data = await resp.json().catch(() => ({}));
        setError(data.error || `Failed to update order #${orderId}`);
        return;
      }
      const updated = await resp.json();
      setOrders((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
    } catch {
      setError("Could not reach server to update status.");
    } finally {
      setUpdatingId(null);
    }
  };

  return (
    <div className="min-h-screen bg-[#FFF9EF] text-gray-900 flex flex-col">
      {/* Header */}
      <header className="bg-white/95 backdrop-blur border-b border-[#1F6F50]/10 px-4 sm:px-6 py-3.5 sticky top-0 z-20">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#1F6F50] hover:bg-[#1F6F50]/10 bg-[#EAF4EF] px-3 py-2 rounded-2xl transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Home</span>
            </Link>
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-2xl bg-[#1F6F50] text-white flex items-center justify-center shadow-sm">
                <Store className="w-5 h-5" />
              </div>
              <div>
                <h1 className="text-lg sm:text-xl font-bold text-[#1F6F50] leading-tight">
                  Kural Angadi
                </h1>
                <p
                  className="text-[11px] font-medium text-[#1F6F50]/80 leading-tight"
                  style={{ fontFamily: '"Noto Sans Tamil", sans-serif' }}
                >
                  குரல் அங்காடி
                </p>
                <p className="text-xs text-gray-500">
                  Voice-first grocery billing · Shopkeeper Board
                </p>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-full border ${
                sseConnected
                  ? "bg-[#EAF4EF] text-[#1F6F50] border-[#1F6F50]/20"
                  : "bg-gray-100 text-gray-600 border-gray-200"
              }`}
            >
              <Radio className={`w-3.5 h-3.5 ${sseConnected ? "animate-pulse" : ""}`} />
              <span>{sseConnected ? "Live updates on" : "Connecting…"}</span>
            </span>
            <span className="text-xs font-bold px-3 py-1.5 rounded-full bg-[#FFF7D6] text-gray-800 border border-[#F2B705]/50">
              {orders.length} {orders.length === 1 ? "order" : "orders"}
            </span>
          </div>
        </div>
      </header>

      {/* Main Board */}
      <main className="flex-1 max-w-7xl w-full mx-auto p-4 sm:p-6">
        {error && (
          <div className="mb-4 bg-red-50 border border-red-200 text-red-700 text-sm font-medium rounded-2xl p-3.5">
            {error}
          </div>
        )}

        {loading ? (
          <div className="bg-white rounded-2xl border border-[#1F6F50]/10 p-12 text-center text-gray-500 shadow-sm">
            Loading orders…
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
            {COLUMNS.map((col) => {
              const colOrders = orders.filter((o) => o.status === col.status);
              const ColIcon = col.Icon;

              return (
                <section
                  key={col.status}
                  className="bg-white/75 rounded-2xl border border-[#1F6F50]/10 p-4 flex flex-col gap-3.5 min-h-[260px]"
                >
                  {/* Column Header */}
                  <div
                    className={`flex items-center justify-between px-4 py-3 rounded-2xl border ${col.headerBg}`}
                  >
                    <div className="flex items-center gap-2">
                      <ColIcon className="w-4 h-4" />
                      <h2 className="font-bold text-base">{col.title}</h2>
                    </div>
                    <span
                      className={`text-xs font-extrabold px-2.5 py-0.5 rounded-full ${col.countBg}`}
                    >
                      {colOrders.length}
                    </span>
                  </div>

                  {/* Order Cards */}
                  {colOrders.length === 0 ? (
                    <div className="flex-1 flex flex-col items-center justify-center py-12 text-center text-gray-400">
                      <ClipboardList className="w-8 h-8 mb-2 text-gray-300" />
                      <p className="text-xs font-medium">No {col.title.toLowerCase()} orders</p>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-3">
                      {colOrders.map((order) => {
                        const isHighlighted = highlightedIds.has(order.id);
                        const isUpi = order.payment_method === "upi";

                        return (
                          <article
                            key={order.id}
                            className={`bg-white rounded-2xl p-4 border transition-all duration-500 vf-card-in ${
                              isHighlighted
                                ? "border-[#F2B705] ring-4 ring-[#F2B705]/30 shadow-lg"
                                : "border-gray-200/80 shadow-[0_4px_16px_rgba(31,111,80,0.06)]"
                            }`}
                          >
                            {/* Card Top */}
                            <div className="flex items-start justify-between gap-2 pb-3 border-b border-dashed border-gray-200">
                              <div>
                                <div className="flex items-center gap-2">
                                  <span className="text-base font-extrabold text-gray-900">
                                    Order #{order.id}
                                  </span>
                                  {isHighlighted && (
                                    <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-full bg-[#F2B705] text-gray-900">
                                      New
                                    </span>
                                  )}
                                </div>
                                <div className="flex items-center gap-2 mt-1">
                                  <span className="text-xs text-gray-500">
                                    {formatTime(order.created_at)}
                                  </span>
                                  <span
                                    className={`inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full ${
                                      isUpi
                                        ? "bg-[#EAF4EF] text-[#1F6F50]"
                                        : "bg-[#FFF7D6] text-amber-900"
                                    }`}
                                  >
                                    {isUpi ? (
                                      <Smartphone className="w-3 h-3" />
                                    ) : (
                                      <Banknote className="w-3 h-3" />
                                    )}
                                    {isUpi ? "UPI" : "Cash"}
                                  </span>
                                </div>
                              </div>

                              <span className="text-lg font-extrabold text-[#1F6F50] tabular-nums">
                                {formatINR(order.total)}
                              </span>
                            </div>

                            {/* Items List */}
                            <ul className="my-3 space-y-1.5 text-sm">
                              {(order.items || []).map((item, idx) => (
                                <li
                                  key={`${order.id}-${item.product_id}-${idx}`}
                                  className="flex items-center justify-between gap-2"
                                >
                                  <span className="text-gray-800">
                                    <span className="font-bold text-[#1F6F50]">
                                      {item.qty} {item.unit}
                                    </span>{" "}
                                    × {item.name}
                                  </span>
                                  <span className="text-xs font-semibold text-gray-500 tabular-nums whitespace-nowrap">
                                    {formatINR(item.line_total)}
                                  </span>
                                </li>
                              ))}
                            </ul>

                            {/* One-click move to next column */}
                            {col.nextStatus ? (
                              <button
                                type="button"
                                disabled={updatingId === order.id}
                                onClick={() => handleStatusChange(order.id, col.nextStatus)}
                                className={`w-full mt-2 py-2.5 px-4 rounded-xl text-sm font-bold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-50 ${col.btnClass}`}
                              >
                                <span>
                                  {updatingId === order.id ? "Updating…" : col.nextLabel}
                                </span>
                                <ArrowRight className="w-4 h-4" />
                              </button>
                            ) : (
                              <div className="mt-2 py-2 px-3 rounded-xl bg-green-50 border border-green-200 text-green-800 text-xs font-bold flex items-center justify-center gap-1.5">
                                <CheckCircle2 className="w-4 h-4 text-green-600" />
                                <span>Ready for pickup</span>
                              </div>
                            )}
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
}

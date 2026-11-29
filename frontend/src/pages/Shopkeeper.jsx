import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

const STATUSES = ["New", "Packing", "Ready"];

const STATUS_STYLES = {
  New: "bg-blue-100 text-blue-800 border-blue-200",
  Packing: "bg-amber-100 text-amber-800 border-amber-200",
  Ready: "bg-green-100 text-green-800 border-green-200",
};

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
    <div className="min-h-screen bg-amber-50 flex flex-col">
      {/* Header */}
      <header className="bg-white border-b border-amber-100 px-4 sm:px-6 py-4">
        <div className="max-w-5xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Link
              to="/"
              className="text-sm font-medium text-amber-800 hover:text-amber-950 bg-amber-100 px-3 py-2 rounded-xl transition-colors"
            >
              ← Home
            </Link>
            <h1 className="text-xl sm:text-2xl font-bold text-gray-900">
              🏪 Shopkeeper Orders
            </h1>
          </div>

          <div className="flex items-center gap-3">
            <span
              className={`inline-flex items-center gap-2 text-xs font-semibold px-3 py-1.5 rounded-full ${
                sseConnected
                  ? "bg-green-100 text-green-800"
                  : "bg-gray-100 text-gray-600"
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  sseConnected ? "bg-green-500 animate-pulse" : "bg-gray-400"
                }`}
              />
              {sseConnected ? "Live updates on" : "Connecting…"}
            </span>
            <span className="text-sm font-medium text-gray-600">
              {orders.length} {orders.length === 1 ? "order" : "orders"}
            </span>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-5xl w-full mx-auto p-4 sm:p-6">
        {error && (
          <div className="mb-4 bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl p-3">
            {error}
          </div>
        )}

        {loading ? (
          <div className="bg-white rounded-2xl border border-amber-100 p-12 text-center text-gray-500">
            Loading orders…
          </div>
        ) : orders.length === 0 ? (
          <div className="bg-white rounded-2xl border border-amber-100 p-16 text-center">
            <div className="text-4xl mb-3">📋</div>
            <p className="text-lg font-semibold text-gray-700">No orders yet</p>
            <p className="text-sm text-gray-500 mt-1">
              Confirmed customer orders will appear here live without refreshing.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {orders.map((order) => {
              const isHighlighted = highlightedIds.has(order.id);
              const badgeStyle =
                STATUS_STYLES[order.status] || "bg-gray-100 text-gray-800 border-gray-200";

              return (
                <article
                  key={order.id}
                  className={`bg-white rounded-2xl p-5 border transition-all duration-500 ${
                    isHighlighted
                      ? "border-orange-400 ring-4 ring-orange-200 shadow-lg"
                      : "border-amber-100 shadow-sm"
                  }`}
                >
                  {/* Card Header */}
                  <div className="flex items-start justify-between gap-3 pb-3 border-b border-gray-100">
                    <div>
                      <div className="flex items-center gap-2">
                        <h2 className="text-lg font-bold text-gray-900">
                          Order #{order.id}
                        </h2>
                        {isHighlighted && (
                          <span className="text-xs font-bold uppercase px-2 py-0.5 rounded-full bg-orange-500 text-white">
                            New
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-gray-500 mt-0.5">
                        {formatTime(order.created_at)} ·{" "}
                        {order.payment_method === "upi" ? "📱 UPI" : "💵 Cash"}
                      </p>
                    </div>

                    <div className="text-right">
                      <span
                        className={`inline-block text-xs font-bold px-2.5 py-1 rounded-full border ${badgeStyle}`}
                      >
                        {order.status}
                      </span>
                      <p className="text-xl font-extrabold text-gray-900 mt-1">
                        ₹{Number(order.total).toFixed(2)}
                      </p>
                    </div>
                  </div>

                  {/* Items List */}
                  <ul className="my-3 divide-y divide-gray-50 text-sm">
                    {(order.items || []).map((item, idx) => (
                      <li
                        key={`${order.id}-${item.product_id}-${idx}`}
                        className="py-1.5 flex items-center justify-between gap-2"
                      >
                        <span className="text-gray-800 font-medium">
                          <span className="text-orange-700 font-semibold">
                            {item.qty} {item.unit}
                          </span>{" "}
                          × {item.name}
                        </span>
                        <span className="text-gray-600 font-semibold whitespace-nowrap">
                          ₹{Number(item.line_total).toFixed(2)}
                        </span>
                      </li>
                    ))}
                  </ul>

                  {/* Status Buttons */}
                  <div className="pt-3 border-t border-gray-100 flex items-center gap-2">
                    {STATUSES.map((st) => {
                      const active = order.status === st;
                      return (
                        <button
                          key={st}
                          type="button"
                          disabled={active || updatingId === order.id}
                          onClick={() => handleStatusChange(order.id, st)}
                          className={`flex-1 py-2.5 px-3 rounded-xl text-sm font-semibold transition-colors ${
                            active
                              ? "bg-gray-900 text-white cursor-default"
                              : "bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200 disabled:opacity-50"
                          }`}
                        >
                          {st}
                        </button>
                      );
                    })}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
}

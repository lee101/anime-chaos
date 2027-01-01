"""Bounded, sampled-time linear key reduction for the editable motion reel."""

import numpy as np


def simplify(values, tolerance, fixed=()):
    """One independent slope interval per curve; the returned mask includes both ends.

    An interval contains slopes whose straight segment from the last retained
    key is within tolerance at every skipped tick. If a new sample falls
    outside its interval we keep its predecessor and start a fresh interval.
    """
    data = np.asarray(values, dtype=np.float64)
    if data.ndim != 2 or not len(data) or not np.isfinite(data).all():
        raise ValueError("Expected a nonempty frame by channel matrix")
    limit = np.broadcast_to(tolerance, data.shape[1:])
    if not np.isfinite(limit).all() or np.any(limit < 0):
        raise ValueError("Invalid key tolerance")
    selected = np.zeros(data.shape, dtype=bool)
    selected[0] = selected[-1] = True
    start = np.zeros(data.shape[1], dtype=np.int32)
    anchor = data[0].copy()
    low = np.full_like(anchor, -np.inf)
    high = np.full_like(anchor, np.inf)
    protected = set(fixed)
    for i in range(1, len(data)):
        delta = data[i] - anchor
        elapsed = i - start
        slope = delta / elapsed
        restart = (slope < low) | (slope > high)
        if restart.any():
            selected[i - 1, restart] = True
            anchor[restart] = data[i - 1, restart]
            start[restart] = i - 1
            delta[restart] = data[i, restart] - anchor[restart]
            elapsed[restart] = 1
            low[restart] = -np.inf
            high[restart] = np.inf
        if i in protected:
            selected[i] = True
            anchor[:] = data[i]
            start[:] = i
            low.fill(-np.inf)
            high.fill(np.inf)
        else:
            low = np.maximum(low, (delta - limit) / elapsed)
            high = np.minimum(high, (delta + limit) / elapsed)
    return selected

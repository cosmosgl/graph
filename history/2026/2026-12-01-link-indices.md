# Exact link indices past 2^24 points

**Change:** `fix(links): accept Uint32Array links — indices above 2^24 stay exact` (PR not opened yet)

**Why:** `setLinks` took only a `Float32Array`, which holds every integer only up
to 16,777,216 (2^24). Larger point indices were rounded to a neighbouring
integer that still passed `isPointIndex`, so links attached to the wrong points
without any error. Points draw correctly, because they are addressed by texel
coordinates, so nothing looked broken.

**Notes:** `setLinks` (and `GraphSimulation.setLinks`) now also take a
`Uint32Array`, kept as is, without a copy. `Float32Array` still works, so nothing
breaks; the JSDoc and API reference say when to switch. Texel coordinates for
the link buffers are computed on the CPU from the integer index, as before. A
test shows a `Float32Array` reaching the wrong point and a `Uint32Array` reaching
the right one.

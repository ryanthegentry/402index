;; 402index Off-Thread Quantized Vector Search — WebAssembly MVP + SIMD128 Kernel
;;
;; Human-auditable WAT reference corresponding 1-to-1 with the deterministic bytecode
;; builder in src/services/vec-wasm-simd.js.
;;
;; Single-memory layout (all regions 16-byte aligned; scratch sits below BIT_BASE so
;; memory.grow() never relocates fixed scratch regions):
;;
;;   0      .. 191     Q_BIT_BASE       (192 B)     Query bit[1536] vector
;;   192    .. 1727    Q_INT8_BASE      (1,536 B)   Query int8[1536] vector
;;   1728   .. 2751    DOT_OUT_BASE     (1,024 B)   Stage 2 output: 256 x i32 dot products
;;   2752   .. 19135   HAMMING_OUT_BASE (16,384 B)  Stage 1 output: 4,096 x i32 Hamming distances
;;   19136  .. 412351  CAND_INT8_BASE   (393,216 B) Stage 2 candidate scratch: 256 x int8[1536]
;;   412352 .. ∞       BIT_BASE         (N x 192 B) Contiguous bit[1536] table (grows upward)
;;
;; Note: The full int8[1536] table lives in a standard JS Int8Array outside WASM linear
;; memory; only <= 2,000 Stage 2 candidates are copied into CAND_INT8_BASE in 256-vector
;; batches.

(module
  (import "env" "memory" (memory 8))

  ;; Stage 1: Compute exact Hamming distances in [0, 1536] for `vecCount` vectors
  ;; starting at `vecOffset` in the bit table, writing i32 results to HAMMING_OUT_BASE.
  ;; Uses v128.xor + i8x16.popcnt + unsigned widening (i16x8.extadd_pairwise_i8x16_u,
  ;; i32x4.extadd_pairwise_i16x8_u). Max u16 lane sum across 12 chunks is 12 * 16 = 192.
  (func (export "hamming_scan") (param $vecOffset i32) (param $vecCount i32)
    (local $i i32)
    (local $base i32)
    (local $j i32)
    (local $acc16 v128)
    (local $acc32 v128)

    (if (i32.le_s (local.get $vecCount) (i32.const 0))
      (then (return)))

    ;; base = BIT_BASE (412352) + vecOffset * 192
    (local.set $base
      (i32.add (i32.const 412352) (i32.mul (local.get $vecOffset) (i32.const 192))))
    (local.set $i (i32.const 0))

    (block $outer_done
      (loop $outer
        (local.set $acc16 (v128.const i32x4 0 0 0 0))
        (local.set $j (i32.const 0))

        (loop $inner
          (local.set $acc16
            (i16x8.add
              (local.get $acc16)
              (i16x8.extadd_pairwise_i8x16_u
                (i8x16.popcnt
                  (v128.xor
                    (v128.load offset=0 align=16 (local.get $j))
                    (v128.load offset=0 align=16 (i32.add (local.get $base) (local.get $j))))))))
          (br_if $inner
            (i32.lt_u
              (local.tee $j (i32.add (local.get $j) (i32.const 16)))
              (i32.const 192))))

        (local.set $acc32 (i32x4.extadd_pairwise_i16x8_u (local.get $acc16)))

        ;; HAMMING_OUT_BASE (2752) + i * 4 = horizontal sum of 4 i32 lanes
        (i32.store offset=2752 align=4
          (i32.shl (local.get $i) (i32.const 2))
          (i32.add
            (i32.add
              (i32.add
                (i32x4.extract_lane 0 (local.get $acc32))
                (i32x4.extract_lane 1 (local.get $acc32)))
              (i32x4.extract_lane 2 (local.get $acc32)))
            (i32x4.extract_lane 3 (local.get $acc32))))

        (local.set $base (i32.add (local.get $base) (i32.const 192)))
        (br_if $outer
          (i32.lt_s
            (local.tee $i (i32.add (local.get $i) (i32.const 1)))
            (local.get $vecCount))))))

  ;; Stage 2: Compute exact signed i32 dot products between Q_INT8_BASE and `count`
  ;; (<= 256) candidate int8[1536] vectors at CAND_INT8_BASE, writing results to DOT_OUT_BASE.
  ;; Uses i16x8.extend_{low,high}_i8x16_s + i32x4.dot_i16x8_s.
  ;; Max absolute sum is 1536 * 128 * 128 = 25,165,824 << 2^31 - 1 (overflow-free).
  (func (export "dot_int8_batch") (param $count i32)
    (local $i i32)
    (local $base i32)
    (local $j i32)
    (local $qv v128)
    (local $cv v128)
    (local $acc v128)

    (if (i32.le_s (local.get $count) (i32.const 0))
      (then (return)))

    (local.set $base (i32.const 19136))
    (local.set $i (i32.const 0))

    (block $outer_done
      (loop $outer
        (local.set $acc (v128.const i32x4 0 0 0 0))
        (local.set $j (i32.const 0))

        (loop $inner
          (local.set $qv (v128.load offset=192 align=16 (local.get $j)))
          (local.set $cv (v128.load offset=0 align=16 (i32.add (local.get $base) (local.get $j))))

          (local.set $acc
            (i32x4.add
              (i32x4.add
                (local.get $acc)
                (i32x4.dot_i16x8_s
                  (i16x8.extend_low_i8x16_s (local.get $qv))
                  (i16x8.extend_low_i8x16_s (local.get $cv))))
              (i32x4.dot_i16x8_s
                (i16x8.extend_high_i8x16_s (local.get $qv))
                (i16x8.extend_high_i8x16_s (local.get $cv)))))

          (br_if $inner
            (i32.lt_u
              (local.tee $j (i32.add (local.get $j) (i32.const 16)))
              (i32.const 1536))))

        ;; DOT_OUT_BASE (1728) + i * 4 = horizontal sum of 4 i32 lanes
        (i32.store offset=1728 align=4
          (i32.shl (local.get $i) (i32.const 2))
          (i32.add
            (i32.add
              (i32.add
                (i32x4.extract_lane 0 (local.get $acc))
                (i32x4.extract_lane 1 (local.get $acc)))
              (i32x4.extract_lane 2 (local.get $acc)))
            (i32x4.extract_lane 3 (local.get $acc))))

        (local.set $base (i32.add (local.get $base) (i32.const 1536)))
        (br_if $outer
          (i32.lt_s
            (local.tee $i (i32.add (local.get $i) (i32.const 1)))
            (local.get $count))))))
)

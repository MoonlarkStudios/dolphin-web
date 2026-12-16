// SPDX-License-Identifier: GPL-2.0-or-later
// Inside ExecuteOneBlock. A table handle identifies compiled code, never a
// particular guest PC, timing charge or link descriptor.
  static_assert(DOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH && DOLPHIN_GUEST_FAST_EXIT &&
                !DOLPHIN_WEB_STATIC_EXIT_LINK_STATS);
  auto& joins = guest_join::session;
  const auto eligible = [&] {
    return redispatch_enabled && static_links_enabled && !s_sampling_lookups &&
           !s_regions_enabled.load(std::memory_order_relaxed) &&
           *redispatch_state_ptr == CPU::State::Running && ppc_state.downcount > 0 &&
           !ppc_state.Exceptions && !(ppc_state.feature_flags & FEATURE_FLAG_PERFMON);
  };
#ifdef DOLPHIN_GUEST_JOIN_ENTRY
  // A pending training edge carries only a handle. The scanner decodes
  // the actual target on its next iteration, after live link resolution.
  unsigned pending_source = 0;
  // Replay policy changes at a field boundary outside ExecuteOneBlock.
  const bool training = joins.training;
  const bool lookup_enabled = joins.policy == guest_join::Policy::Lookup ||
                              joins.policy == guest_join::Policy::Execute;
  const auto try_join = [&](const u8* entry, unsigned handle) {
    const auto* plan = joins.lookup(handle);
#else
  const auto try_join = [&](const u8* entry) {
    if (joins.policy == guest_join::Policy::Idle || joins.policy == guest_join::Policy::Track)
      return false;
    const auto* plan = joins.lookup(complete_handle(entry));
#endif
    if (!plan || !eligible() || !plan->fn)
      return false;
    if (joins.policy == guest_join::Policy::Lookup) {
      // Observe real eligible plan hits even when ordinary dispatch is used.
      ++joins.counts.bypassed;
      return false;
    }

    // Copy charges before calling guest code. A helper may invalidate the
    // callback stream. Only Resolve can dereference the published descriptor.
    struct Charge {
      u32 cycles, loads, fp;
      const StaticExitLinks::Descriptor* links;
    };
    const auto read = [](const u8* current) {
      const auto& b = *reinterpret_cast<const WasmBlockOperands*>(current + sizeof(AnyCallback));
      return Charge{b.downcount, b.num_load_stores, b.num_fp_inst, &b.links};
    };
    auto current = read(entry);
    const auto charge = [&] {
      ppc_state.pc = ppc_state.npc;
      ppc_state.downcount -= current.cycles;
      UpdatePerformanceMonitorIfNeeded(current.cycles, current.loads, current.fp, ppc_state);
      StaticExitLinks::Publish(&ppc_state, current.links);
    };
    const auto helpers = guest_join::helper_serial;
    const u32 msr = ppc_state.msr.Hex;
    auto& counts = joins.counts;
    auto next = [&](unsigned index) {
      charge();
      if (helpers != guest_join::helper_serial || msr != ppc_state.msr.Hex || !eligible()) {
        ++counts.barriers;
        return false;
      }
      const auto link = static_link_scope.Resolve(
          &m_block_cache, &ppc_state, m_block_cache.StaticLinkEpoch(),
          static_cast<u32>(ppc_state.feature_flags), ppc_state.pc);
      if (complete_handle(link.entry) != plan->handles[index + 1])
        return false;
      static_link_scope.BeginBlock(m_block_cache.StaticLinkEpoch(),
                                   static_cast<u32>(ppc_state.feature_flags));
      current = read(link.entry);
      DOLPHIN_WEB_HOT_COUNT(++s_wasm_redispatch_iter_count);
      ++s_wasm_block_run_count;
      ++counts.inside;
      return true;
    };
    ++counts.attempts;
    ++s_wasm_block_run_count;
    const auto result = guest_join::run(next,
        reinterpret_cast<int (*)(int)>(static_cast<std::uintptr_t>(plan->fn)),
        static_cast<int>(reinterpret_cast<std::uintptr_t>(&ppc_state)));
    if (!result) {
      charge();
      ++counts.full;
    } else if (result == 1) {
      ++counts.halts;
    } else {
      ++counts.stops;
    }
    return true;
  };

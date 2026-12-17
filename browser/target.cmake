# Share Dolphin's build settings, embedded assets and JIT with the standalone
# build. Neither frontend adapter belongs in this source list.
function(add_browser_host target directory)
  add_web_executable(${target} ${ARGN}
    "${RETRO_ROOT}/engine/engine.cpp" "${RETRO_ROOT}/engine/dolphin.cpp"
    "${RETRO_ROOT}/browser/bindings.cpp")
  target_compile_definitions(${target} PRIVATE DOLPHIN_BROWSER_CLOCK)
  set_target_properties(${target} PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${directory}"
    OUTPUT_NAME engine LINK_OPTIONS "${standalone_options}")
  target_link_options(${target} PRIVATE "-sJSPI=1"
    "-sJSPI_EXPORTS=['browser_boot','browser_save','browser_load','browser_stop']")
endfunction()

add_browser_host(dolphin_browser "${RETRO_ROOT}/libretro-build/browser" "${DOLPHIN_WASM_CORE_SOURCE}")

function(add_browser_probe target directory)
  add_browser_host(${target} "${RETRO_ROOT}/libretro-build/${directory}" "${probe}" "${interpreter}")
  target_link_options(${target} PRIVATE --emit-symbol-map)
  target_compile_definitions(${target} PRIVATE DOLPHIN_GUEST_PROFILE ${ARGN})
  target_include_directories(${target} PRIVATE "${RETRO_ROOT}/test")
endfunction()

function(add_dispatch_probe name)
  add_browser_probe(dolphin_browser_${name} browser-probe-${name} DOLPHIN_GUEST_VARIANT ${ARGN})
  target_compile_options(dolphin_browser_${name} PRIVATE
    -UDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH -DDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH=1)
endfunction()

add_browser_probe(dolphin_browser_probe browser-probe)
add_browser_probe(dolphin_browser_exit browser-probe-exit DOLPHIN_GUEST_VARIANT DOLPHIN_GUEST_FAST_EXIT=1)
add_dispatch_probe(block)
add_dispatch_probe(both DOLPHIN_GUEST_FAST_EXIT=1)
add_dispatch_probe(regions DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_REGIONS=1)
add_dispatch_probe(region-modes DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_REGIONS=1
  DOLPHIN_GUEST_REGION_MODES=1)
add_dispatch_probe(region-fe DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_REGIONS=1
  DOLPHIN_GUEST_REGION_FE=1)
function(add_msr_probe name)
  add_dispatch_probe(${name} DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_REGIONS=1
    DOLPHIN_GUEST_REGION_FE=1 DOLPHIN_GUEST_REGION_MSR=1 ${ARGN})
  target_sources(dolphin_browser_${name} PRIVATE "${RETRO_ROOT}/test/msr-oracle.cpp")
endfunction()
add_msr_probe(region-msr)
add_msr_probe(region-xer DOLPHIN_GUEST_REGION_XER=1)
add_msr_probe(region-returns DOLPHIN_GUEST_REGION_XER=1 DOLPHIN_GUEST_REGION_RETURNS=1)
add_msr_probe(region-rfi DOLPHIN_GUEST_REGION_XER=1 DOLPHIN_GUEST_REGION_RFI=1)
add_msr_probe(region-continue DOLPHIN_GUEST_REGION_XER=1 DOLPHIN_GUEST_REGION_RFI=1 DOLPHIN_GUEST_REGION_CONTINUE=1)
add_msr_probe(region-unmatched DOLPHIN_GUEST_REGION_XER=1 DOLPHIN_GUEST_REGION_RFI=1 DOLPHIN_GUEST_REGION_UNMATCHED=1)
# Keep the interrupt and MMIO probes out of all timed binaries.
set(vi_probe "${guest}/VideoInterface.cpp" "${guest}/PixelEngine.cpp")
set_source_files_properties(${vi_probe} PROPERTIES GENERATED TRUE)
target_sources(dolphin_browser_region-unmatched PRIVATE ${vi_probe})
add_dispatch_probe(region-audio DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_REGIONS=1
  DOLPHIN_GUEST_REGION_FE=1 DOLPHIN_GUEST_MIXER=1)
# Only the provenance probe substitutes the instrumented mixer for the archive member.
set(mixer_probe "${guest}/Mixer.cpp")
set_source_files_properties("${mixer_probe}" PROPERTIES GENERATED TRUE)
target_sources(dolphin_browser_region-audio PRIVATE "${mixer_probe}")
# Change one thing at a time against the combined dispatch and exit control.
add_dispatch_probe(masked DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_FP_GUARD)
add_dispatch_probe(lookup DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_FAST_LOOKUP=1)
add_dispatch_probe(select DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_CR_SELECT)
add_dispatch_probe(loads DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_DEAD_LOADS)
add_dispatch_probe(frame DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_COMPACT_FRAME)
add_dispatch_probe(chain DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_CHAIN=1)
add_dispatch_probe(join DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_JOIN=1)
add_dispatch_probe(entry DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_JOIN=1 DOLPHIN_GUEST_JOIN_ENTRY=1)
# Entry counts are for attribution only. Keep them out of the timed probes.
add_dispatch_probe(census DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_DEAD_LOADS
  DOLPHIN_GUEST_COMPACT_FRAME DOLPHIN_GUEST_CENSUS)

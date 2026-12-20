# Loaded after the regular worker and browser targets. The paired workers
# inherit flags from their direct counterparts below.

# Isolate test instrumentation in separate targets. Let Ninja track the
# adapter, headers and archives on every build, including profile-only runs.
function(add_guest_worker target directory response)
  add_retroarch(${target} "${directory}" "${response}" "${entrypoint}" "${interpreter}" ${sources})
  target_compile_definitions(${target} PRIVATE DOLPHIN_GUEST_PROFILE)
  target_include_directories(${target} PRIVATE "${RETRO_ROOT}/test")
endfunction()
set(guest_frontend "${guest}/frontend.rsp")
add_guest_worker(dolphin_guest_linked "${guest}" "${guest_frontend}")

# Optional comparisons. Keep the transition counters out of BOTH timed
# executables. The fork supplies the direct callback arm and its inline hint.
add_guest_worker(dolphin_guest_direct "${guest}/direct" "${guest_frontend}")
target_compile_options(dolphin_guest_direct PRIVATE
  -UDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH -DDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH=1)
add_guest_worker(dolphin_guest_transitions "${guest}/transitions" "${guest_frontend}")
target_compile_definitions(dolphin_guest_transitions PRIVATE DOLPHIN_GUEST_TRANSITIONS)

# Take the switches from the matching direct build, including its guest
# clock and picture hooks. RetroArch still owns the frontend timer and loop.
function(add_retroarch_probe name base response)
  set(direct dolphin_browser_${base})
  set(target dolphin_guest_${name})
  add_guest_worker(${target} "${guest}/${name}" "${guest}/${response}.rsp")
  get_target_property(flags ${direct} COMPILE_DEFINITIONS)
  list(FILTER flags INCLUDE REGEX "^DOLPHIN_(GUEST_|BROWSER_CLOCK)")
  target_compile_definitions(${target} PRIVATE DOLPHIN_GUEST_RETROARCH ${flags})
  get_target_property(opts ${direct} COMPILE_OPTIONS)
  # Replacing the worker's options must preserve the archive path map.
  set_property(TARGET ${target} PROPERTY COMPILE_OPTIONS ${opts} "${archive_path_map}")
endfunction()

function(add_guest_standalone target directory)
  add_web_executable(${target} "${entrypoint}" ${ARGN})
  target_include_directories(${target} PRIVATE "${RETRO_ROOT}/test")
  set_target_properties(${target} PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${directory}" OUTPUT_NAME dolphin-core-upstream LINK_OPTIONS "${standalone_options}")
  target_link_options(${target} PRIVATE --emit-symbol-map)
endfunction()
add_guest_standalone(dolphin_guest_standalone "${guest}")
function(add_guest_variant name feature)
  add_guest_standalone(dolphin_guest_${name} "${guest}/${name}" "${interpreter}")
  target_compile_definitions(dolphin_guest_${name} PRIVATE DOLPHIN_GUEST_VARIANT ${feature}=1)
endfunction()
add_guest_variant(fast DOLPHIN_GUEST_FAST_EXIT)
add_guest_variant(swap DOLPHIN_GUEST_ROTATE_SWAP)
add_guest_variant(fp DOLPHIN_GUEST_DIRECT_FP)
add_guest_variant(guard DOLPHIN_GUEST_FP_GUARD)
add_guest_variant(fallback DOLPHIN_GUEST_FP_FALLBACK)
add_guest_variant(regions DOLPHIN_GUEST_REGIONS)

function(add_browser_probe target directory)
  add_browser_host(${target} "${RETRO_ROOT}/libretro-build/${directory}" "${entrypoint}" "${interpreter}")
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
target_sources(dolphin_browser_region-continue PRIVATE "${RETRO_ROOT}/test/gather-oracle.cpp")

# Only the split oracle and the dedicated test worker get the split
# translator. The staged source used for release links stays untouched.
function(add_split_probes)
  set(dir "libretro-build/region-split")
  set(patch "${RETRO_ROOT}/test/region-split/CachedInterpreter.cpp.patch")
  set(split "${RETRO_ROOT}/${dir}/CachedInterpreter.cpp")
  add_custom_command(OUTPUT "${split}"
    COMMAND "${CMAKE_COMMAND}" -E make_directory "${dir}"
    COMMAND "${CMAKE_COMMAND}" -E copy "${interpreter}" "${split}"
    COMMAND git apply --no-index --whitespace=error-all "--directory=${dir}" "${patch}"
    DEPENDS "${interpreter}" "${patch}" WORKING_DIRECTORY "${RETRO_ROOT}" VERBATIM)
  set(interpreter "${split}")
  add_msr_probe(region-split DOLPHIN_GUEST_REGION_XER=1 DOLPHIN_GUEST_REGION_RFI=1 DOLPHIN_GUEST_REGION_CONTINUE=1)
  target_sources(dolphin_browser_region-split PRIVATE "${RETRO_ROOT}/test/gather-oracle.cpp")
  add_retroarch(dolphin_split_worker "${RETRO_ROOT}/${dir}" "${frontend}" "${entrypoint}" "${split}" ${sources})
  target_compile_definitions(dolphin_split_worker PRIVATE DOLPHIN_WEB_REGION_RUNTIME=1)
  target_include_directories(dolphin_split_worker PRIVATE "${RETRO_ROOT}/compiler/runtime")
  target_compile_options(dolphin_split_worker PRIVATE
    -UDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH -DDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH=1)
endfunction()
add_split_probes()
add_msr_probe(region-unmatched DOLPHIN_GUEST_REGION_XER=1 DOLPHIN_GUEST_REGION_RFI=1 DOLPHIN_GUEST_REGION_UNMATCHED=1)
# Keep the interrupt and MMIO probes out of all timed binaries.
set(vi_probe "${guest}/VideoInterface.cpp" "${guest}/PixelEngine.cpp")
set_source_files_properties(${vi_probe} PROPERTIES GENERATED TRUE)
target_sources(dolphin_browser_region-unmatched PRIVATE ${vi_probe})
add_dispatch_probe(region-audio DOLPHIN_GUEST_FAST_EXIT=1 DOLPHIN_GUEST_REGIONS=1
  DOLPHIN_GUEST_REGION_FE=1 DOLPHIN_GUEST_MIXER=1)
# Only provenance probes substitute the instrumented mixer for the archive member.
set(mixer_probe "${guest}/Mixer.cpp")
# Staged before configure. Marking it GENERATED makes the archive depend
# on every probe that also compiles Mixer.cpp, including their custom commands.
target_sources(dolphin_browser_region-audio PRIVATE "${mixer_probe}")

# Keep the three phase-marked translation units local to the audio probe.
# Like the mixer, these resolve ahead of the normal core archive members.
function(add_audio_probe)
  set(dir "libretro-build/audio-production/guest")
  set(patch "${RETRO_ROOT}/test/audio-guest.patch")
  get_target_property(core_dir core SOURCE_DIR)
  set(inputs "${interpreter}" "${guest}/Fifo.cpp" "${core_dir}/CoreTiming.cpp")
  set(probes "")
  foreach(input IN LISTS inputs)
    get_filename_component(name "${input}" NAME)
    list(APPEND probes "${RETRO_ROOT}/${dir}/${name}")
  endforeach()
  add_custom_command(OUTPUT ${probes}
    COMMAND "${CMAKE_COMMAND}" -E make_directory "${dir}"
    COMMAND "${CMAKE_COMMAND}" -E copy ${inputs} "${dir}"
    COMMAND git apply --no-index --whitespace=error-all "--directory=${dir}" "${patch}"
    DEPENDS ${inputs} "${patch}" WORKING_DIRECTORY "${RETRO_ROOT}" VERBATIM)
  add_retroarch(dolphin_audio_worker "${RETRO_ROOT}/libretro-build/audio-production"
    "${out}/audio-production.rsp" "${entrypoint}" ${probes} "${mixer_probe}" ${sources})
  foreach(property IN ITEMS COMPILE_DEFINITIONS COMPILE_OPTIONS INCLUDE_DIRECTORIES)
    get_target_property(regular dolphin_emulatorjs ${property})
    set_property(TARGET dolphin_audio_worker PROPERTY ${property} "${regular}")
  endforeach()
  target_compile_definitions(dolphin_audio_worker PRIVATE
    DOLPHIN_AUDIO_PRODUCTION=1 DOLPHIN_GUEST_MIXER=1 DOLPHIN_GUEST_SERVICE=1)
  target_include_directories(dolphin_audio_worker PRIVATE "${RETRO_ROOT}/test" "${RETRO_ROOT}/platform")
endfunction()
add_audio_probe()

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

# Only these paired probes share the direct host's region settings.
add_retroarch_probe(region-rfi region-rfi worker)
add_retroarch_probe(region-continue region-continue worker)
# Keep the extra OpenAL callback and instrumented mixer out of timing builds.
add_retroarch_probe(region-service region-rfi service)
target_compile_definitions(dolphin_guest_region-service PRIVATE DOLPHIN_GUEST_SERVICE)
target_sources(dolphin_guest_region-service PRIVATE "${mixer_probe}")

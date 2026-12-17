# Inject only into the separate prototype build. Keep the fork checkout untouched.
if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
  function(enable_retro)
    if(NOT TARGET dolphin_web_core)
      return()
    endif()
    # Replace one implementation in the shared backend. Retain its original
    # compile options and link dependencies in every frontend and probe.
    get_target_property(webgpu_sources videowebgpu SOURCES)
    if(NOT "WebGPUCommandStream.cpp" IN_LIST webgpu_sources)
      message(FATAL_ERROR "Review the pinned WebGPU command stream target")
    endif()
    set(stream "${RETRO_ROOT}/emulatorjs-build/guest/WebGPUCommandStream.cpp")
    list(REMOVE_ITEM webgpu_sources "WebGPUCommandStream.cpp")
    set_property(TARGET videowebgpu PROPERTY SOURCES ${webgpu_sources} "${stream}")
    set_source_files_properties("${stream}" TARGET_DIRECTORY videowebgpu PROPERTIES
      INCLUDE_DIRECTORIES "${RETRO_ROOT}/platform"
      COMPILE_OPTIONS "-ffile-prefix-map=${RETRO_ROOT}=dolphin-web")
    get_target_property(standalone_options dolphin_web_core LINK_OPTIONS)
    target_sources(dolphin_web_core PRIVATE
      "${RETRO_ROOT}/engine/dolphin.cpp"
      "${RETRO_ROOT}/engine/engine.cpp"
      "${RETRO_ROOT}/libretro/core.cpp")
    target_include_directories(dolphin_web_core PRIVATE
      "${RETRO_ROOT}/vendor/libretro-common/include" "${DOLPHIN_WASM_SHARED_SOURCE_DIR}")
    set_target_properties(dolphin_web_core PROPERTIES OUTPUT_NAME "dolphin_libretro")
    # Let a JS frontend register real WASM function pointers through the table.
    # Only lifecycle calls yield to the worker event loop. retro_run stays synchronous.
    target_link_options(dolphin_web_core PRIVATE "-sJSPI=1"
      "-sJSPI_EXPORTS=['retro_load_game','retro_serialize','retro_unserialize','retro_unload_game','retro_deinit']")
    get_target_property(options dolphin_web_core LINK_OPTIONS)
    list(TRANSFORM options REPLACE "EXPORTED_RUNTIME_METHODS=\\[" "EXPORTED_RUNTIME_METHODS=['addFunction','removeFunction',")
    set_property(TARGET dolphin_web_core PROPERTY LINK_OPTIONS "${options}")
    # The browser frontend is a sibling executable. Reuse Dolphin's target
    # properties while CMake still owns paths, quoting and link dependencies.
    include("${RETRO_ROOT}/emulatorjs/target.cmake")
    include("${RETRO_ROOT}/browser/target.cmake")
    # Only these paired probes share the direct host's region settings.
    add_retroarch_probe(region-rfi region-rfi worker)
    add_retroarch_probe(region-continue region-continue worker)
    # Keep the extra OpenAL callback and instrumented mixer out of timing builds.
    add_retroarch_probe(region-service region-rfi service)
    target_compile_definitions(dolphin_guest_region-service PRIVATE DOLPHIN_GUEST_SERVICE)
    target_sources(dolphin_guest_region-service PRIVATE "${mixer_probe}")
  endfunction()
  cmake_language(DEFER CALL enable_retro)
endif()

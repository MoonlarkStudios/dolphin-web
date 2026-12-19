# Inject only into the separate prototype build. Keep the fork checkout untouched.
if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
  option(DOLPHIN_WEB_BUILD_PROBES "Register instrumented comparison targets" OFF)
  # Every translation unit must see the same Mixer and FifoManager definitions.
  # Change the include root when adding a shadowed header. Ninja otherwise
  # keeps objects whose depfiles still point at the old upstream definition.
  include_directories(BEFORE "${RETRO_ROOT}/emulatorjs-build/guest/headers")
  # Keep compiler options and link dependencies on the original target.
  # Only the pinned, staged copy of the selected source is compiled.
  function(replace_guest_source target pattern)
    get_target_property(sources ${target} SOURCES)
    set(original "${sources}")
    list(FILTER original INCLUDE REGEX "${pattern}")
    list(LENGTH original count)
    if(NOT count EQUAL 1)
      message(FATAL_ERROR "Review the pinned ${target} source for ${pattern}")
    endif()
    get_filename_component(name "${original}" NAME)
    get_filename_component(directory "${original}" DIRECTORY)
    if(directory AND NOT IS_ABSOLUTE "${directory}")
      get_target_property(source_dir ${target} SOURCE_DIR)
      get_filename_component(directory "${directory}" ABSOLUTE BASE_DIR "${source_dir}")
    endif()
    set(patched "${RETRO_ROOT}/emulatorjs-build/guest/${name}")
    list(REMOVE_ITEM sources "${original}")
    set_property(TARGET ${target} PROPERTY SOURCES ${sources} "${patched}")
    set_source_files_properties("${patched}" TARGET_DIRECTORY ${target} PROPERTIES
      INCLUDE_DIRECTORIES "${RETRO_ROOT}/platform;${directory}"
      COMPILE_OPTIONS "-ffile-prefix-map=${RETRO_ROOT}=dolphin-web")
  endfunction()

  function(enable_retro)
    if(NOT TARGET dolphin_web_core)
      return()
    endif()
    # The plain Libretro and direct hosts use the compiler from the archive.
    # Share FIFO semantics with the worker without its region or probe flags.
    replace_guest_source(core "^PowerPC/CachedInterpreter/CachedInterpreter[.]cpp$")
    replace_guest_source(audiocommon "^Mixer[.]cpp$")
    replace_guest_source(glslang "/SPIRV/SpvTools[.]cpp$")
    replace_guest_source(videocommon "^CommandProcessor[.]cpp$")
    replace_guest_source(videocommon "^Fifo[.]cpp$")
    replace_guest_source(videowebgpu "^WebGPUCommandStream[.]cpp$")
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
    if(DOLPHIN_WEB_BUILD_PROBES)
      include("${RETRO_ROOT}/test/targets.cmake")
    endif()
  endfunction()
  cmake_language(DEFER CALL enable_retro)
endif()

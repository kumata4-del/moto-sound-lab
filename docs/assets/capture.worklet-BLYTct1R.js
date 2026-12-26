/** 流れてきた波形を、加工せずに画面側へ渡す。出力には何も書かないので無音 */
registerProcessor('capture', class extends AudioWorkletProcessor {
  process([[channel]]) {
    if (channel) this.port.postMessage(channel.slice())
    return true
  }
})

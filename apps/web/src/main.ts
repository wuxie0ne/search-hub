import { createApp } from "vue";
import { createPinia } from "pinia";
import ElementPlus from "element-plus";
import "element-plus/dist/index.css";

import App from "./App.vue";
import { router } from "./router";
import "./styles.css";

const app = createApp(App);
app.use(createPinia()).use(router).use(ElementPlus);
window.addEventListener("searchhub:unauthorized", () => void router.push({ name: "login" }));
app.mount("#app");

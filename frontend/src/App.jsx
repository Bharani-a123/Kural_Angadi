import { Routes, Route } from "react-router-dom";
import Home from "./pages/Home";
import Customer from "./pages/Customer";
import Shopkeeper from "./pages/Shopkeeper";

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<Home />} />
      <Route path="/customer" element={<Customer />} />
      <Route path="/shopkeeper" element={<Shopkeeper />} />
    </Routes>
  );
}
